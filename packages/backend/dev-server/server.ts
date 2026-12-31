import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { inspect } from "node:util";
import type { ConnectedApps } from "@remit/auth-service/connected-apps";
import { logger } from "@remit/logger";
import {
	metricsContentType,
	onScrape,
	renderMetrics,
	setAccountSyncAges,
} from "@remit/logger-lambda/metrics";
import { installNodeLogger, withTelemetry } from "@remit/logger-lambda/node";
import { storageUntilRemoved } from "@remit/mailbox-service";
import {
	isStorageNotFoundError,
	parseExportArchiveKey,
	UPLOAD_ROUTE_PREFIX,
} from "@remit/storage-service";
import type { APIGatewayProxyResult } from "aws-lambda";
import { env } from "expect-env";
import express, {
	type NextFunction,
	type Request,
	type Response,
} from "express";
import { OpenAPISpec } from "../src/api.js";
import { localIdentityFromEnv } from "../src/auth.js";
import { configFromEnv } from "../src/config/from-env.js";
import { handlers, publicHandlers } from "../src/handlers/index.js";
import { safeJsonParse } from "../src/json.js";
import {
	type FindSessionPerson,
	identityFromSelfHostRequest,
} from "../src/jwt-auth.js";
import { createApiEventHandler } from "../src/lambda.js";
import { servePageSession } from "../src/page-session.js";
import { BUILD_HEADER } from "../src/partition.js";
import { publicFetch } from "../src/public-fetch.js";
import { serveApi } from "../src/serve.js";
import { getClient } from "../src/service/data-client.js";
import type { DeleteSignIn } from "../src/types.js";
import { authorizeContentRequest } from "./content-auth.js";
import { recordedType, serveContent } from "./content-handler.js";
import { resolveContentPath } from "./content-path.js";
import { parseAllowedOrigins, resolveAllowOrigin } from "./cors.js";
import { imageProxyRoute } from "./image-proxy-route.js";
import { createLambdaContext, createLambdaEvent } from "./lambda-helpers.js";
import { pageRoute } from "./page-route.js";
import { checkRelationalStore } from "./relational-health.js";
import { collectAccountSyncAges } from "./sync-age.js";
import { receiveUpload } from "./upload-handler.js";

installNodeLogger();

const app = express();
let connectedApps: ConnectedApps | null = null;
let deleteSignIn: DeleteSignIn = async () => {};
let sessionPerson: FindSessionPerson = async () => null;
const config = configFromEnv(process.env);
const caller = {
	localIdentity: localIdentityFromEnv(process.env),
	sessionPerson: (headers: Headers) => sessionPerson(headers),
};
const handler = withTelemetry(
	createApiEventHandler(serveApi({ handlers, publicHandlers }), {
		config,
		...caller,
		client: getClient,
		connectedApps: async () => connectedApps,
		deleteSignIn: (person) => deleteSignIn(person),
	}),
);

app.use((_req: Request, res: Response, next: NextFunction) => {
	res.set(BUILD_HEADER, config.commit);
	next();
});

// The self-host relational backend runs better-auth behind Caddy; the
// AWS-local (DynamoDB) dev path runs neither. Everything gated on "not the
// AWS-local path" keys off this.
const isSelfHostBackend = process.env.DATA_BACKEND === "sqlite";

// CORS is driven by CORS_ALLOWED_ORIGINS (comma-separated, or `*`). On the
// self-host backend it is required config — refuse to start if unset, so the
// deployed edge is never accidentally wide open by omission. On the AWS-local
// dev path it defaults to `*` to keep the existing local flow working.
const configuredCorsOrigins = parseAllowedOrigins(
	process.env.CORS_ALLOWED_ORIGINS,
);
if (isSelfHostBackend && configuredCorsOrigins.length === 0) {
	throw new Error(
		"Missing required env var CORS_ALLOWED_ORIGINS (comma-separated origins, or '*')",
	);
}
const corsAllowedOrigins =
	configuredCorsOrigins.length > 0 ? configuredCorsOrigins : ["*"];

// better-auth owns identity on the self-host backends. Its handler must be
// mounted BEFORE express.json() (better-auth reads the raw body itself; a prior
// json parser leaves its fetch calls hanging). This mirrors the production edge
// where the same better-auth service sits in front of the API.
if (isSelfHostBackend) {
	const {
		createAuth,
		createPeopleDirectory,
		openIdentityStore,
		personOfSession,
		resolveAuthConfig,
		toNodeHandler,
		withRateLimitLogging,
	} = await import("@remit/auth-service");
	const { createConnectedApps } = await import(
		"@remit/auth-service/connected-apps"
	);
	const authConfig = resolveAuthConfig();
	const store = await openIdentityStore(authConfig.connectionString);
	const auth = await createAuth(authConfig, store);
	// The kill switch is applied before the first request: with it off, every
	// session and MCP grant is revoked here, on every boot.
	const people = await createPeopleDirectory({
		auth,
		store,
		baseURL: authConfig.baseURL,
	});
	people.applySignInSwitch(authConfig.signInEnabled);
	connectedApps = createConnectedApps(store.db);
	deleteSignIn = async ({ sub }) => people.deleteSignIn(sub);
	sessionPerson = (headers) => personOfSession(auth, headers);
	app.all(/^\/api\/auth\//, toNodeHandler(withRateLimitLogging(auth)));
}

// Ahead of the body parsers, not after them: a body refused for its size never
// reaches a route, and without these headers the browser reads that refusal as
// a network failure instead of the reason it carries.
app.use((req: Request, res: Response, next: NextFunction) => {
	const allowOrigin = resolveAllowOrigin(
		req.headers.origin,
		corsAllowedOrigins,
	);
	if (allowOrigin) {
		res.header("Access-Control-Allow-Origin", allowOrigin);
		if (allowOrigin !== "*") res.header("Vary", "Origin");
	}
	res.header(
		"Access-Control-Allow-Methods",
		"GET, POST, PUT, DELETE, OPTIONS, PATCH",
	);
	res.header(
		"Access-Control-Allow-Headers",
		"Origin, X-Requested-With, Content-Type, Accept, Authorization, X-Remit-Step-Up",
	);

	if (req.method === "OPTIONS") {
		res.sendStatus(200);
	} else {
		next();
	}
});

// The self-hosted upload receiver, the write-side twin of /content below. The
// URL that reaches here was minted by the storage backend and carries its own
// authority: an HMAC over the storage key, an expiry and the exact byte count.
// No bearer token, for the same reason /content has none — the grant has to
// travel in the URL itself. A hosted deployment presigns against block storage
// instead and nothing arrives here at all.
app.put(
	new RegExp(`^${UPLOAD_ROUTE_PREFIX}.+$`),
	async (req: Request, res: Response) => {
		const storageKey = req.path.slice(UPLOAD_ROUTE_PREFIX.length);
		const client = await getClient();

		const storage = storageUntilRemoved(client.storage, client.account);

		const result = await receiveUpload(storage, {
			storageKey,
			exp: typeof req.query.exp === "string" ? req.query.exp : undefined,
			max: typeof req.query.max === "string" ? req.query.max : undefined,
			sig: typeof req.query.sig === "string" ? req.query.sig : undefined,
			body: req,
			nowSeconds: Math.floor(Date.now() / 1000),
			secret: process.env.BETTER_AUTH_SECRET,
			findLiveReservation: (accountConfigId, outboxAttachmentId) =>
				client.outboxAttachment.hasLiveReservation(
					accountConfigId,
					outboxAttachmentId,
				),
		});

		res.setHeader("x-remit-upload-reason", result.reason);
		res.status(result.status);
		res.send(result.status === 204 ? undefined : result.reason);
	},
);

const identify = (req: Request) =>
	identityFromSelfHostRequest(createLambdaEvent(req), {
		...caller,
		publicOrigin: config.publicOrigin,
	});

app.all(
	"/session",
	pageRoute(identify, (req, person) => servePageSession(req.method, person)),
);

app.post("/image-proxy", imageProxyRoute(identify, publicFetch));

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true }));

// Express answers a refused body and logs the error. This sets what that line
// says and leaves the answer alone.
app.use((error: unknown, _req: Request, _res: Response, next: NextFunction) => {
	if (error instanceof Error && "body" in error && "status" in error) {
		const line = `Request body refused with status ${error.status}`;
		Object.assign(error, { [inspect.custom]: () => line });
	}
	next(error);
});

app.get("/health", async (_req: Request, res: Response) => {
	const relationalStoreReachable = await checkRelationalStore();
	if (!relationalStoreReachable) {
		res.status(503).json({ status: "unhealthy" });
		return;
	}
	res.json({
		status: "ok",
		timestamp: new Date().toISOString(),
		service: "remit-backend-local",
	});
});

// The scrape endpoint (standalone-observability D2), on the port this server
// already serves on. Caddy refuses it on the public origin, also under /api
// (deploy/vps/caddy/routes.caddy).
//
// The per-account sync age is a database read, so it is collected when a scrape
// arrives rather than tracked as syncs complete. A read that fails fails the
// scrape: a signal that could not be evaluated must not render as a healthy
// number. Only the self-host backends have a store to read here — the
// AWS-local dev path composes its client from outside this module.
if (isSelfHostBackend) {
	onScrape(async () => {
		const client = await getClient();
		setAccountSyncAges(await collectAccountSyncAges(client, Date.now()));
	});
}

app.get("/metrics", async (_req: Request, res: Response) => {
	const body = await renderMetrics().catch((error: unknown) => {
		logger.error({ error: String(error) }, "Metrics collection failed");
		return null;
	});
	if (body === null) {
		res.status(500).type("text/plain").send("metrics collection failed\n");
		return;
	}
	res.setHeader("content-type", metricsContentType).send(body);
});

// Swagger UI exposes the full API schema, so it must never be on the public
// surface. On the self-host backends this server is the deployed backend
// container; gate the docs to the AWS-local dev path only.
//
// Dynamic import, not a static one: swagger-ui-express uses `__dirname` to
// locate its bundled assets on disk, which esbuild only shims (not
// eliminates) for an unconditional top-level import — that shim plus this
// file's own top-level `await import("@remit/auth-service")` above
// makes the bundle's module format ambiguous to Node
// (`ERR_AMBIGUOUS_MODULE_SYNTAX`), crashing every backend container start,
// including the ones that never take this branch. A dynamic import here
// keeps swagger-ui-express (and its `__dirname` shim) out of module scope
// entirely unless this is the AWS-local dev path.
if (!isSelfHostBackend) {
	const swaggerUi = await import("swagger-ui-express");
	const localSpec = { ...OpenAPISpec };
	if (localSpec.servers) {
		localSpec.servers[0].url = "/";
	}
	app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(localSpec));
}

// Local stand-in for the CloudFront `/content/*` behavior. In production the
// Lambda@Edge JWT verifier guards these requests and CloudFront serves them
// from the storage S3 bucket via OAC. Locally we stream the bytes from the
// filesystem-backed storage location keyed by URL path. No JWT check — this
// server only runs against an isolated dev/e2e DynamoDB + storage tree.
//
// `LOCAL_CONTENT_STORAGE_BASE` lets the e2e/smoke fixture point this server at
// the same absolute filesystem root it seeded under (repo-relative), since
// the fixture writes from the repo root while the dev-server's cwd is the
// playwright workspace.
const STORAGE_LOCAL_PATH = process.env.STORAGE_LOCAL_PATH ?? ".remit/storage";
const STORAGE_BASE = resolve(
	process.env.LOCAL_CONTENT_STORAGE_BASE ?? process.cwd(),
	STORAGE_LOCAL_PATH,
);

app.get(/^\/content\/.+$/, async (req: Request, res: Response) => {
	const storageKey = req.path.replace(/^\/content\//, "");

	// On the self-host stack this route is the deployed content-delivery surface;
	// require a valid signed URL (HMAC + expiry, scoped to the owning account)
	// before touching storage. Bearer auth can't ride on an `<img src>` content
	// load, so the signature carried in the query string is the authorization.
	const auth = authorizeContentRequest({
		dataBackend: process.env.DATA_BACKEND,
		secret: process.env.BETTER_AUTH_SECRET,
		relativePath: storageKey,
		exp: typeof req.query.exp === "string" ? req.query.exp : undefined,
		sig: typeof req.query.sig === "string" ? req.query.sig : undefined,
		nowSeconds: Math.floor(Date.now() / 1000),
	});
	if (!auth.authorized) {
		res.status(auth.status).setHeader("x-remit-403-reason", auth.reason);
		res.send(auth.reason);
		return;
	}

	const fullPath = resolveContentPath(STORAGE_BASE, storageKey);
	if (fullPath === null) {
		res.status(400).send("invalid path");
		return;
	}

	// An archive holds a whole mailbox, so it is streamed from disk, and a
	// download that broke off can resume with a Range request.
	const archive = parseExportArchiveKey(storageKey);
	if (archive) {
		res.sendFile(storageKey, {
			root: STORAGE_BASE,
			cacheControl: false,
			headers: {
				"cache-control": "private, no-store",
				"content-disposition": `attachment; filename="remit-export-${archive.archiveId}.zip"`,
				"x-content-type-options": "nosniff",
			},
		});
		return;
	}

	const client = await getClient();
	const result = await serveContent(
		{
			// ENOENT means the body isn't synced yet (→ 202); any other read error
			// throws so express 500s it — never masked as a missing body.
			readObject: async (path) =>
				readFile(path).catch((error: unknown) => {
					if (isStorageNotFoundError(error)) return null;
					throw error;
				}),
			recordedType: (key) => recordedType(client, key),
			lookupMessage: async (messageId) => {
				// A gone message row means nothing to re-arm — still answer 202.
				const message = await client.message.get(messageId).catch(() => null);
				return message
					? { mailboxId: message.mailboxId, uid: message.uid }
					: null;
			},
			requestBodySync: async (input) => {
				await client.bodySyncQueue?.requestBodySync(input);
			},
		},
		{ fullPath, storageKey, publicOrigin: config.publicOrigin },
	);

	res.status(result.status);
	for (const [name, value] of Object.entries(result.headers)) {
		res.setHeader(name, value);
	}
	// Not `send`, which adds an ETag. With one, WebKit keeps the file, also after a
	// sign-out. Without one it doesn't. Every link is signed anew, so no browser
	// asks for the same address again.
	res.end(result.body);
});

app.all(/(.*)/, async (req: Request, res: Response) => {
	const event = createLambdaEvent(req);
	const context = createLambdaContext();

	const result: APIGatewayProxyResult = await handler(event, context);
	const headers = (result.headers ?? {}) as Record<string, string>;

	let body: unknown = result.body;

	if (
		typeof body === "string" &&
		headers["Content-Type"]?.includes("application/json")
	) {
		const parsed = await safeJsonParse<unknown>(body).catch(() => undefined);
		if (parsed === undefined) {
			logger.error("Failed to parse JSON body");
		} else if (
			parsed &&
			typeof parsed === "object" &&
			"statusCode" in parsed &&
			"body" in parsed
		) {
			const inner = (parsed as { body: unknown }).body;
			body =
				typeof inner === "string"
					? await safeJsonParse(inner).catch(() => inner)
					: inner;
		} else {
			body = parsed;
		}
	}

	res
		.setHeaders(new Map(Object.entries(headers)))
		.status(result.statusCode)
		.send(body);
});

const port = env.SERVER_PORT;

// This file is the backend image's entrypoint, so its startup output is the
// first thing a log collector reads from the container. It goes through the
// logger for the same reason every other line does: one JSON object per line is
// the contract in deploy/vps/README.md, and a banner printed alongside it is a
// line the pipeline cannot parse.
//
// This is also the everyday `npm run dev` server, so the addresses stay whole
// and clickable — `url`, not a port a developer has to assemble one themselves.
// Exported so a test that drives this exact app can shut the listener down
// afterwards; nothing else has any business holding it.
export const listener = app.listen(Number(port), "0.0.0.0", () => {
	// biome-ignore lint/plugin/no-logger-info: the configuration a container came up on is an audit-grade signal
	logger.info(
		{
			port: Number(port),
			url: `http://localhost:${port}`,
			dataBackend: process.env.DATA_BACKEND,
			nodeEnv: env.NODE_ENV,
			...(isSelfHostBackend
				? {}
				: { apiDocsUrl: `http://localhost:${port}/api-docs` }),
		},
		"Backend listening",
	);

	process.send?.("ready");
});

// Outlasts the idle timeout of every proxy that reuses connections to it.
listener.keepAliveTimeout = 65_000;

export default app;
