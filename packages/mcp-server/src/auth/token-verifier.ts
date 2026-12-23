import type { McpPrincipal } from "../server.js";

export type TokenVerification =
	| { ok: true; principal: McpPrincipal }
	| { ok: false; description: string };

export interface TokenVerifier {
	/** Refuses a token for another resource than this one, `/mcp` when left out. */
	verify(bearer: string, resource?: string): Promise<TokenVerification>;
}
