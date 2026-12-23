import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { CONTROL_PATH, connectFakeGoogle, type FakeGoogle } from "./client.js";
import { ApiError, SignInError } from "./errors.js";
import { Google } from "./google.js";
import type { Failure, SeenRequest } from "./types.js";

export * from "./client.js";

export interface RunningFakeGoogle extends FakeGoogle {
	origin: string;
	client: { id: string; secret: string };
	close(): Promise<void>;
}

interface Answer {
	status: number;
	body?: object;
	location?: string;
}

const bodyOf = async (request: IncomingMessage) => {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk);
	return Buffer.concat(chunks).toString();
};

const isGoogles = (error: unknown): error is ApiError | SignInError =>
	error instanceof ApiError || error instanceof SignInError;

const answerOf = (
	google: Google,
	request: IncomingMessage,
	body: string,
	failure: Failure["with"] | undefined,
): Answer => {
	const { method = "GET", headers, url = "/" } = request;
	const { pathname: path, searchParams: query } = new URL(url, "http://google");
	const isToken = path === "/token";
	if (typeof failure === "object") {
		const { status, reason } = failure;
		throw isToken
			? new SignInError(status, reason, reason)
			: new ApiError(status, reason, reason);
	}
	if (method === "GET" && path === "/o/oauth2/v2/auth") {
		return { status: 302, location: google.signIn.authorize(query) };
	}
	if (method === "POST" && isToken) {
		const tokens = google.signIn.token(new URLSearchParams(body));
		return { status: 200, body: tokens };
	}
	const result = google.answer({
		method,
		path,
		query,
		authorization: headers.authorization,
		ifMatch: headers["if-match"],
		body: body === "" ? {} : JSON.parse(body),
	});
	return { status: result ? 200 : 204, body: result };
};

/** Starts a stand-in for Google on this machine. The README says what it does. */
export const startFakeGoogle = async ({
	port = 0,
	host = "127.0.0.1",
	client = { id: "fake-google-client", secret: "fake-google-secret" },
}: {
	port?: number;
	host?: string;
	client?: { id: string; secret: string };
} = {}): Promise<RunningFakeGoogle> => {
	const google = new Google(client);
	const requests: SeenRequest[] = [];
	const controls = { ...google.controls, requests: () => requests };

	const control = (name: string, body: string): Answer => {
		const run = controls[name as keyof typeof controls] as
			| ((...args: unknown[]) => unknown)
			| undefined;
		if (run === undefined) throw new Error("no such control");
		return { status: 200, body: { result: run(...JSON.parse(body)) } };
	};

	const server = createServer(async (request, response) => {
		const { method = "GET", url = "/" } = request;
		const body = await bodyOf(request);
		const isControl = url.startsWith(CONTROL_PATH);
		const failure = isControl
			? undefined
			: google.failureOf(method, new URL(url, "http://google").pathname);
		if (failure === "LoseRequest") {
			requests.push({ method, path: url, status: failure });
			request.socket.destroy();
			return;
		}
		const answer = await Promise.resolve()
			.then(() =>
				isControl
					? control(url.slice(CONTROL_PATH.length), body)
					: answerOf(google, request, body, failure),
			)
			.catch(
				(error): Answer =>
					isGoogles(error) && !isControl
						? { status: error.status, body: error.body() }
						: // A mistake in a test or in here. Google never answers this.
							{ status: 501, body: { error: String(error) } },
			);
		// A 501 means that no work was done, and the test has to see that.
		const isLost = failure === "LoseAnswer" && answer.status !== 501;
		if (!isControl) {
			const status = isLost ? failure : answer.status;
			requests.push({ method, path: url, status });
		}
		if (isLost) {
			request.socket.destroy();
			return;
		}
		response.writeHead(answer.status, {
			...(answer.body && { "content-type": "application/json" }),
			...(answer.location && { location: answer.location }),
		});
		response.end(answer.body && JSON.stringify(answer.body));
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, resolve);
	});
	const { port: bound } = server.address() as AddressInfo;
	const origin = `http://127.0.0.1:${bound}`;
	return {
		...connectFakeGoogle(origin),
		origin,
		client,
		close: () =>
			new Promise((resolve) => {
				google.reports.close();
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
};
