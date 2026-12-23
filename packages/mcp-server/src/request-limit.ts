import { readRequestBody } from "@modelcontextprotocol/sdk/server/requestBody.js";
import type { McpRequestHandler } from "./server.js";

// The same as on the app's own path, in packages/apisix/config.yaml.
export const REQUEST_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Refuses a body that is too large to hold in memory. It is here and not in
 * Caddy, because Caddy refuses without a content type, which the generated
 * client can't read.
 */
export const withRequestLimit =
	(handle: McpRequestHandler): McpRequestHandler =>
	async (request) => {
		// The HTTP server reads no more than the length that was declared.
		const declared = request.headers.get("content-length");
		if (declared !== null && Number(declared) <= REQUEST_MAX_BYTES) {
			return handle(request);
		}
		if (request.body === null) return handle(request);
		const body = await readRequestBody(request, REQUEST_MAX_BYTES);
		if (body.tooLarge) {
			return Response.json(
				{
					code: "payload_too_large",
					message: "The request is larger than 10 MB.",
				},
				{ status: 413 },
			);
		}
		return handle(new Request(request, { body: body.text }));
	};
