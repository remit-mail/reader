import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { after, before, it } from "node:test";

const CADDY_ROUTES = new URL(
	"../../../deploy/vps/caddy/routes.caddy",
	import.meta.url,
);

let server: Server;

before(async () => {
	process.env.BETTER_AUTH_SECRET = "a-signing-secret-of-at-least-32-characters";
	process.env.CORS_ALLOWED_ORIGINS = "https://mail.example.com";
	process.env.SERVER_PORT = "0";
	server = (await import("./server.js")).listener;
});

after(async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

it("keeps an idle socket open longer than Caddy does", () => {
	const caddy = readFileSync(CADDY_ROUTES, "utf8").match(
		/^\s*keepalive (\d+)s$/m,
	);
	assert.ok(caddy, "routes.caddy sets no keepalive in seconds");
	assert.ok(server.keepAliveTimeout > Number(caddy[1]) * 1_000);
});
