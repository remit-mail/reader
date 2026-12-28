import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import express, { type Request, type Response } from "express";
import { defaultErrorCode, handleError } from "../src/error.js";
import { type ImageFetch, serveImageProxy } from "../src/image-proxy.js";
import type { HandlerIdentity } from "../src/types.js";

/** `POST /image-proxy`: a picture of a mail, fetched by the server. */
export const imageProxyRoute = (
	identify: (req: Request) => Promise<HandlerIdentity>,
	fetch: ImageFetch,
) => [
	express.text(),
	async (req: Request, res: Response): Promise<void> => {
		const identity = await identify(req).catch(handleError);
		if ("statusCode" in identity) {
			res.status(identity.statusCode).type("json").send(identity.body);
			return;
		}
		if (identity.kind === "anonymous") {
			res
				.status(401)
				.json({ code: defaultErrorCode(401), message: "Unauthorized" });
			return;
		}
		const picture = await serveImageProxy(
			new globalThis.Request("http://localhost/image-proxy", {
				method: "POST",
				body: typeof req.body === "string" ? req.body : "",
			}),
			identity.accountConfigId,
			fetch,
		);
		res.status(picture.status).setHeaders(picture.headers);
		const body = Readable.fromWeb(picture.body as never);
		// A picture that breaks off has its log line already, and ends the
		// connection. When the page is gone, the picture ends too.
		await pipeline(body, res).catch(() => body.destroy());
	},
];
