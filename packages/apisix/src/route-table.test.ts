import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRoutes } from "./route-table.js";

const uriOf = (path: string): string | undefined => buildRoutes([path])[0]?.uri;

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
