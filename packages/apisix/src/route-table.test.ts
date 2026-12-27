import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "yaml";
import { buildRoutes, renderConfig } from "./route-table.js";

const uriOf = (path: string): string | undefined => buildRoutes([path])[0]?.uri;

test("the gateway sends on the paths of the spec, the sign-in and the health check, and nothing else", () => {
	const config = parse(
		renderConfig({
			routes: buildRoutes(["/config", "/accounts/{accountId}"]),
			backendHost: "backend",
			backendPort: 8080,
		}),
	) as { routes: { uri: string }[] };

	assert.deepEqual(
		config.routes.map(({ uri }) => uri),
		["/api/auth/*", "/health", "/config", "/accounts/:accountId"],
	);
});

test("a path parameter keeps its place in the route", () => {
	assert.equal(
		uriOf("/accounts/oauth/{provider}/callback"),
		"/accounts/oauth/:provider/callback",
	);
});

test("a token segment carrying the .ics suffix routes as a trailing wildcard", () => {
	// radixtree has no spelling for a parameter followed by literal text inside
	// one segment, and a route it cannot express is a subscription that 404s at
	// the edge.
	assert.equal(uriOf("/feeds/calendar/{feedToken}.ics"), "/feeds/calendar/*");
});

test("a mixed segment anywhere but last fails the generator", () => {
	assert.throws(
		() => buildRoutes(["/feeds/{feedToken}.ics/events"]),
		/no route form/,
	);
});
