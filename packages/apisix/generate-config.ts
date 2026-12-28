#!/usr/bin/env node --import tsx
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildRoutes, renderConfig } from "./src/route-table.js";

/**
 * Generate the APISIX standalone (etcd-less) route table from the OpenAPI spec.
 *
 * The gateway asks nobody who they are: the backend does that for every request.
 * It only sends on the paths that the spec has, so `/metrics` stays inside.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..");

const BACKEND_HOST = process.env.APISIX_BACKEND_HOST ?? "host.docker.internal";
const BACKEND_PORT = Number(process.env.APISIX_BACKEND_PORT ?? "5436");

interface OpenApiSpec {
	paths: Record<string, unknown>;
}

const spec: OpenApiSpec = JSON.parse(
	readFileSync(
		resolve(REPO_ROOT, "build/remit-openapi3/openapi.json"),
		"utf-8",
	),
);

const paths = Object.keys(spec.paths);

const config = renderConfig({
	routes: buildRoutes(paths),
	backendHost: BACKEND_HOST,
	backendPort: BACKEND_PORT,
});

const outPath = resolve(__dirname, "apisix.yaml");
writeFileSync(outPath, config);
console.log(`apisix: wrote ${paths.length} business routes → ${outPath}`);
