import { setTimeout } from "node:timers/promises";
import { deviceLogin } from "./device-login.js";

const origin = process.env.MCP_PUBLIC_ORIGIN;
if (!origin) {
	process.stderr.write("Missing required env var: MCP_PUBLIC_ORIGIN\n");
	process.exit(2);
}

// It runs next to the connector, and asks it there. This container may not know
// the public address, and doesn't trust a certificate that the server signed itself.
const connector = `http://127.0.0.1:${process.env.MCP_PORT}`;

const result = await deviceLogin(new URL(origin).origin, {
	fetch: (input, init) => {
		const { pathname, search } = new URL(String(input));
		return fetch(`${connector}${pathname}${search}`, init);
	},
	print: (line) => process.stdout.write(`${line}\n`),
	sleep: (ms) => setTimeout(ms),
});

if (!result.ok) {
	const reasons: Record<string, string> = {
		access_denied: "The request was denied on the approval page.",
		expired_token: "The code expired before it was approved. Run this again.",
	};
	process.stderr.write(
		`Signing in failed: ${reasons[result.error] ?? `${result.error} ${result.description}`}\n`,
	);
	process.exit(1);
}

process.stdout.write(
	`\nSigned in. Add remit to Claude Code with:\n\n${result.command}\n`,
);
