// The reachability half of the metrics endpoint (docs/design/standalone-observability.md
// D2): `/metrics` is on the compose network only. That is a property of the
// deployment surface — which port is published, which path Caddy routes — so it
// is asserted against the committed compose file and Caddyfile rather than a
// running stack.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const COMPOSE = readFileSync(
	join(ROOT, "deploy", "vps", "docker-compose.sqlite.yml"),
	"utf8",
);
const ROUTES = readFileSync(
	join(ROOT, "deploy", "vps", "caddy", "routes.caddy"),
	"utf8",
);

// Services at two-space indent, their `ports:`/`profiles:` at four, entries at
// six.
function serviceBlocks(source) {
	const result = {};
	let inServices = false;
	let service = null;
	let inPorts = false;
	for (const line of source.split("\n")) {
		if (/^services:\s*$/.test(line)) {
			inServices = true;
			continue;
		}
		if (!inServices) continue;
		if (/^\S/.test(line)) {
			inServices = false;
			service = null;
			inPorts = false;
			continue;
		}
		const svc = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
		if (svc) {
			service = svc[1];
			result[service] = { ports: [], profiles: [] };
			inPorts = false;
			continue;
		}
		if (!service) continue;
		const profiles = line.match(/^ {4}profiles:\s*\[(.*)\]\s*$/);
		if (profiles) {
			result[service].profiles = profiles[1]
				.split(",")
				.map((name) => name.trim().replace(/^["']|["']$/g, ""))
				.filter(Boolean);
			continue;
		}
		if (/^ {4}ports:/.test(line)) {
			inPorts = true;
			continue;
		}
		if (inPorts) {
			const entry = line.match(/^ {6}- (.+?)\s*$/);
			if (entry) {
				result[service].ports.push(entry[1].replace(/^["']|["']$/g, ""));
				continue;
			}
			if (/^ {2,4}\S/.test(line)) inPorts = false;
		}
	}
	return result;
}

const blocks = serviceBlocks(COMPOSE);
const ports = Object.fromEntries(
	Object.entries(blocks).map(([service, block]) => [service, block.ports]),
);
const published = Object.entries(ports).filter(
	([, entries]) => entries.length > 0,
);

describe("the metrics endpoint is not published to the host", () => {
	it("leaves caddy the only service reachable off the host", () => {
		const reachable = published
			.filter(([, entries]) =>
				entries.some((entry) => !entry.startsWith("127.0.0.1:")),
			)
			.map(([service]) => service);
		assert.deepEqual(reachable, ["caddy"]);
	});
});

// D13. Both UIs are unauthenticated views of data that must not leave the box —
// every container's log lines, and every series including the per-account ones.
// The loopback bind is the access control, so it is asserted, not assumed: an
// operator reaches them over an SSH tunnel or the box's tailnet.
describe("the observability profile binds loopback and nothing else", () => {
	const observability = Object.entries(blocks)
		.filter(([, block]) => block.profiles.includes("observability"))
		.map(([service]) => service);

	it("is exactly dozzle and victoriametrics", () => {
		assert.deepEqual(observability.sort(), ["dozzle", "victoriametrics"]);
	});

	it("is the only thing that publishes a loopback port", () => {
		const loopback = published
			.filter(([, entries]) =>
				entries.some((entry) => entry.startsWith("127.0.0.1:")),
			)
			.map(([service]) => service);
		assert.deepEqual(loopback.sort(), ["dozzle", "victoriametrics"]);
	});

	it("binds every one of its published ports to 127.0.0.1", () => {
		for (const service of observability) {
			for (const entry of ports[service]) {
				assert.match(
					entry,
					/^127\.0\.0\.1:/,
					`${service} publishes ${entry}, which is reachable off the host`,
				);
			}
		}
	});

	it("leaves the host address literal, however the port is configured", () => {
		for (const service of observability) {
			for (const entry of ports[service]) {
				assert.ok(
					!/^\$\{|^"?\$\{/.test(entry),
					`${service}'s bind address comes from ${entry}, so .env can move it off loopback`,
				);
			}
		}
	});

	it("stays off unless the profile is asked for", () => {
		for (const service of observability) {
			assert.deepEqual(blocks[service].profiles, ["observability"]);
		}
	});
});

// The scrape list is the second half of "is it actually being collected": a
// target silently dropped from this file is a signal that stops existing without
// anything failing.
describe("VictoriaMetrics scrapes every service that owns a signal", () => {
	const scrape = readFileSync(
		join(ROOT, "deploy", "vps", "observability", "scrape.yml"),
		"utf8",
	);
	const targets = [...scrape.matchAll(/- targets: \["([^"]+)"\]/g)].map(
		(match) => match[1],
	);

	it("names the five endpoints D3 assigns a signal to", () => {
		assert.deepEqual(targets.sort(), [
			"account-worker:9464",
			"backend:8080",
			"imap-worker:9464",
			"queue:9324",
			"smtp-worker:9464",
		]);
	});

	it("scrapes nothing outside the compose network", () => {
		for (const target of targets) {
			assert.ok(
				Object.hasOwn(blocks, target.split(":")[0]),
				`${target} is not a service in this compose file`,
			);
		}
	});
});

// That Caddy refuses the backend's own /metrics is in caddy-routes.test.mjs.
describe("what Caddy can reach", () => {
	it("is no worker, no queue and no observability UI", () => {
		const upstreams = [...ROUTES.matchAll(/reverse_proxy (\S+)/g)];
		assert.deepEqual([...new Set(upstreams.map((match) => match[1]))].sort(), [
			"backend:8080",
			"mcp:8080",
			"web:8080",
		]);
	});
});

// The one container holding /var/run/docker.sock. D3 keeps update state where it
// already is, on the updater_state volume, rather than giving that container a
// network listener to re-export a fact `remit status` already prints.
describe("the updater gets no listener", () => {
	it("still binds no port", () => {
		assert.deepEqual(ports.updater, []);
	});
});
