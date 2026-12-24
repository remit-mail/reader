import type { SignInClient } from "@remit/mail-oauth-service";
import type { OAuthState } from "./oauth-state.js";
import { type RawApiResponse, rawApiResponse } from "./response.js";

/** How long a person has to finish a sign-in after its start. */
export const SIGN_IN_SECONDS = 10 * 60;

const isSecure = ({ redirectUri }: SignInClient): boolean =>
	redirectUri.startsWith("https://");

/**
 * Every sign-in has a cookie of its own, so two can run side by side. A browser
 * takes the `__Host-` prefix only with `Secure`, which plain http can't have.
 */
const cookieNameOf = (client: SignInClient, nonce: string): string =>
	`${isSecure(client) ? "__Host-" : ""}remit-sign-in-${nonce}`;

const cookieOf = (
	client: SignInClient,
	nonce: string,
	maxAge: number,
): string =>
	[
		`${cookieNameOf(client, nonce)}=1`,
		"Path=/",
		`Max-Age=${maxAge}`,
		"HttpOnly",
		"SameSite=Lax",
		...(isSecure(client) ? ["Secure"] : []),
	].join("; ");

export const startedCookie = (client: SignInClient, nonce: string): string =>
	cookieOf(client, nonce, SIGN_IN_SECONDS);

export const finishedCookie = (client: SignInClient, nonce: string): string =>
	cookieOf(client, nonce, 0);

/**
 * Whether this browser started the sign-in, and it can still be finished. A
 * state from a version without an end time can't.
 */
export const canFinish = (
	client: SignInClient,
	{ nonce, expiresAt }: OAuthState,
	cookies: Readonly<Record<string, unknown>>,
): boolean =>
	expiresAt > Date.now() && cookies[cookieNameOf(client, nonce)] !== undefined;

/**
 * A page of its own, because the settings page asks a person to sign in first,
 * and whoever opens an old link may not have a login here.
 */
export const startAgainPage = (webOrigin: string): RawApiResponse =>
	rawApiResponse({
		statusCode: 400,
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
			"Content-Security-Policy":
				"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
		},
		body: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect the mailbox again - Remit</title>
<style>
:root { color-scheme: light dark; }
body { max-width: 28rem; margin: 20vh auto 0; padding: 0 1.5rem; font: 1rem/1.5 system-ui, sans-serif; }
h1 { font-size: 1.375rem; line-height: 1.3; }
</style>
</head>
<body>
<h1>This sign-in can't be finished here</h1>
<p>Open Remit in your browser, sign in there, and connect the mailbox again. On an iPhone or iPad, use Safari and not the app on your home screen.</p>
<p><a href="${webOrigin}">Open Remit</a></p>
</body>
</html>
`,
	});
