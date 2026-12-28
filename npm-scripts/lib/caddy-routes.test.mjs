// The way from Caddy to the backend (caddy/routes.caddy): the committed files in
// the deployment's own Caddy, in front of stand-ins for the backend and the web
// server that say what they were handed.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const DEPLOY = join(ROOT, "deploy", "vps");
const TMP_ROOT = join(ROOT, ".tmp");
mkdirSync(TMP_ROOT, { recursive: true });

const CR = ["docker", "podman"].find(
	(candidate) =>
		spawnSync(candidate, ["info"], { stdio: "ignore" }).status === 0,
);
if (!CR && process.env.CI) {
	throw new Error("no container runtime found (docker or podman)");
}

const IMAGE = readFileSync(
	join(DEPLOY, "docker-compose.sqlite.yml"),
	"utf8",
).match(/^ {4}image: (caddy:\S+)$/m)?.[1];

const MIB = 1024 * 1024;

describe("the way from Caddy to the backend", { skip: !CR }, () => {
	const stamp = `remit-caddy-routes-${process.pid}`;
	const run = (...args) => execFileSync(CR, args, { encoding: "utf8" }).trim();
	let workdir = "";
	let port = 0;

	// The path goes out as it is written here. fetch and URL would tidy it.
	const ask = (path, { method = "GET", body } = {}) =>
		new Promise((resolve, reject) => {
			const req = request(
				{
					host: "127.0.0.1",
					port,
					path,
					method,
					headers: body ? { "content-length": body.length } : {},
				},
				(res) => {
					let text = "";
					res.setEncoding("utf8");
					res.on("data", (chunk) => {
						text += chunk;
					});
					res.on("end", () => resolve({ status: res.statusCode, text }));
				},
			);
			req.on("error", reject);
			req.end(body);
		});

	const start = (name, ...args) =>
		run(
			"run",
			"-d",
			"--name",
			`${stamp}-${name}`,
			"--network",
			stamp,
			"--network-alias",
			name,
			...args,
			IMAGE,
		);

	before(async () => {
		workdir = mkdtempSync(join(TMP_ROOT, "caddy-routes-"));
		run("network", "create", stamp);
		for (const [name, answer] of [
			["backend", 'respond "{http.request.uri}|{http.request.body}"'],
			// A query of the request must not come along when Caddy asks for /health.
			[
				"web",
				'@query expression {uri}.startsWith("/health?")\nrespond @query 500\nrespond "web"',
			],
		]) {
			const file = join(workdir, name);
			writeFileSync(file, `:8080 {\n${answer}\n}\n`);
			start(name, "-v", `${file}:/etc/caddy/Caddyfile:ro`);
		}
		start(
			"edge",
			"-p",
			"127.0.0.1::80",
			"-v",
			`${join(DEPLOY, "caddy", "routes.caddy")}:/etc/caddy/routes.caddy:ro`,
			"-v",
			`${join(DEPLOY, "caddy", "off.caddy")}:/etc/caddy/Caddyfile:ro`,
		);
		port = Number(run("port", `${stamp}-edge`, "80/tcp").match(/:(\d+)/)[1]);
		for (let attempt = 0; attempt < 80; attempt += 1) {
			if (await ask("/").catch(() => null)) return;
			await wait(250);
		}
		throw new Error(`Caddy never answered:\n${run("logs", `${stamp}-edge`)}`);
	});

	after(() => {
		for (const name of ["edge", "web", "backend"]) {
			spawnSync(CR, ["rm", "-f", `${stamp}-${name}`], { stdio: "ignore" });
		}
		spawnSync(CR, ["network", "rm", stamp], { stdio: "ignore" });
		if (workdir) rmSync(workdir, { recursive: true, force: true });
	});

	for (const [path, handed] of [
		["/api/auth/get-session", "/api/auth/get-session"],
		["/api/accounts?limit=2", "/accounts?limit=2"],
		["/api/image-proxy", "/image-proxy"],
		["/feeds/calendar/token.ics", "/feeds/calendar/token.ics"],
		["/content/a%2Fb?sig=x", "/content/a%2Fb?sig=x"],
		["/outbox-upload/a?sig=x", "/outbox-upload/a?sig=x"],
		["/health", "/health"],
	]) {
		it(`hands the backend ${path} as ${handed}`, async () => {
			assert.equal((await ask(path)).text, `${handed}|`);
		});
	}

	it("leaves the rest to the web server", async () => {
		assert.equal((await ask("/mail/inbox")).text, "web");
	});

	for (const path of [
		"/metrics",
		"/api/metrics",
		"/api/metrics/",
		"/api/metrics?format=text",
		"/api/METRICS",
		"/API/metrics",
		"/api//metrics",
		"//api/metrics",
		"/api/%6Detrics",
		"/api%2Fmetrics",
		"/api/./metrics",
		"/api/auth/../metrics",
		"/content/../api/metrics",
	]) {
		it(`refuses ${path}`, async () => {
			assert.deepEqual(await ask(path), { status: 404, text: "" });
		});
	}

	it("hands on a body, and refuses one that is over 10 MiB", async () => {
		const post = (path, length) =>
			ask(path, { method: "POST", body: Buffer.alloc(length, "a") });

		for (const path of [
			"/api/auth/sign-in/email",
			"/api/api/auth/sign-in/email",
			"/api/accounts",
		]) {
			const { status, text } = await post(path, 9 * MIB);
			assert.equal(status, 200, path);
			assert.equal(text.split("|")[1].length, 9 * MIB, path);
			assert.equal((await post(path, 11 * MIB)).status, 413, path);
		}
	});

	// Last, because it stops the web server for a while.
	it("lets nothing through to a backend that an update still tests", async () => {
		run("stop", "-t", "0", `${stamp}-web`);
		const answers = ["/api/auth/x", "/api/x", "/content/x"].map((path) =>
			ask(path),
		);
		assert.equal(await Promise.race([...answers, wait(2_000)]), undefined);

		run("start", `${stamp}-web`);
		for (const { status } of await Promise.all(answers)) {
			assert.equal(status, 200);
		}
	});
});
