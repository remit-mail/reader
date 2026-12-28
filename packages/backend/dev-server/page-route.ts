import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Response as Reply, Request } from "express";
import { defaultErrorCode, handleError } from "../src/error.js";
import type { HandlerIdentity, UserIdentity } from "../src/types.js";

/** A route beside the contract, which only the page of a signed-in person calls. */
export const pageRoute =
	(
		identify: (req: Request) => Promise<HandlerIdentity>,
		serve: (req: Request, person: UserIdentity) => Promise<Response> | Response,
	) =>
	async (req: Request, res: Reply): Promise<void> => {
		res.set("Cache-Control", "no-store");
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
		const answer = await serve(req, identity);
		res.status(answer.status).setHeaders(answer.headers);
		const body = Readable.fromWeb(answer.body as never);
		// An answer that breaks off has its log line already, and ends the
		// connection. When the page is gone, the answer ends too.
		await pipeline(body, res).catch(() => body.destroy());
	};
