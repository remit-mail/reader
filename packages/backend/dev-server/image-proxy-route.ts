import express, { type Request } from "express";
import { type ImageFetch, serveImageProxy } from "../src/image-proxy.js";
import type { HandlerIdentity } from "../src/types.js";
import { pageRoute } from "./page-route.js";

/** `POST /image-proxy`: a picture of a mail, fetched by the server. */
export const imageProxyRoute = (
	identify: (req: Request) => Promise<HandlerIdentity>,
	fetch: ImageFetch,
) => [
	express.text(),
	pageRoute(identify, (req, { accountConfigId }) =>
		serveImageProxy(
			typeof req.body === "string" ? req.body : "",
			accountConfigId,
			fetch,
		),
	),
];
