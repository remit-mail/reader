import { createServer } from "node:http";

const PORT = Number(process.env.PORT ?? 8080);

const base64url = (value) => Buffer.from(value).toString("base64url");

const idToken = (email) =>
	`${base64url(JSON.stringify({ alg: "none", typ: "JWT" }))}.${base64url(JSON.stringify({ preferred_username: email, email }))}.unsigned`;

const readConsent = (code) => {
	const consent = JSON.parse(Buffer.from(code, "base64url").toString("utf8"));
	if (typeof consent.scope !== "string" || typeof consent.email !== "string") {
		throw new Error("the code names no scope or email");
	}
	return consent;
};

const tokens = ({ email, scope }) => ({
	token_type: "Bearer",
	expires_in: 3600,
	access_token: "fake-access",
	refresh_token: "fake-refresh",
	id_token: idToken(email),
	scope,
});

const answer = (form) => {
	const grant = form.get("grant_type");
	if (grant === "authorization_code") {
		return [200, tokens(readConsent(form.get("code") ?? ""))];
	}
	// Nobody has a mailbox behind this stand-in. Ending the sign-in here keeps the
	// worker from trying one again and again.
	if (grant === "refresh_token") {
		return [400, { error: "invalid_grant" }];
	}
	return [400, { error: "unsupported_grant_type" }];
};

createServer((request, response) => {
	if (request.method === "GET" && request.url === "/health") {
		response.writeHead(200).end("ok");
		return;
	}
	if (request.method !== "POST" || request.url !== "/token") {
		response.writeHead(404).end();
		return;
	}
	let body = "";
	request.on("data", (chunk) => {
		body += chunk;
	});
	request.on("end", () => {
		Promise.resolve(body)
			.then((form) => answer(new URLSearchParams(form)))
			.catch((error) => [
				400,
				{ error: "invalid_grant", error_description: String(error) },
			])
			.then(([status, payload]) => {
				response.writeHead(status, { "content-type": "application/json" });
				response.end(JSON.stringify(payload));
			});
	});
}).listen(PORT, "0.0.0.0");
