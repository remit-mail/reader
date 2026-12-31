import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { CONTROL_PATH } from "./client.js";
import { ProviderError } from "./errors.js";
import type { Mail } from "./mail.js";
import type { SignIn } from "./sign-in.js";
import type {
	Failure,
	SeenRequest,
	SharedControls,
	SignInAnswer,
} from "./types.js";

export interface Answer {
	status: number;
	body?: object;
	location?: string;
}

export interface HttpRequest {
	method: string;
	path: string;
	query: URLSearchParams;
	headers: IncomingMessage["headers"];
	body: string;
}

/** Everything a stand-in knows. It lives in memory and ends with the process. */
export abstract class StandIn<Said extends SignInAnswer = SignInAnswer> {
	abstract readonly signIn: SignIn<Said>;
	abstract readonly mail: Mail;
	abstract readonly controls: object;
	readonly requests: SeenRequest[] = [];
	readonly #failures: Failure[] = [];
	#waitMs = 0;
	#goOn = Promise.withResolvers<void>();
	#ahead = 0;

	/** The provider's clock. */
	readonly now = () => Date.now() + this.#ahead;

	protected readonly sharedControls: SharedControls<Said> = {
		nextSignIn: (answer) => this.signIn.answerNext(answer),
		endSignIn: (account) => {
			this.signIn.end(account);
			this.mail.hangUp(account);
		},
		mailServers: () => this.mail.addresses(),
		refuseNextLogin: (server) => {
			this.mail.refusals.push(server);
		},
		sentMails: () => this.mail.sent,
		failNext: (failure) => {
			for (let left = failure.times ?? 1; left > 0; left -= 1) {
				this.#failures.push(failure);
			}
		},
		slowDown: (milliseconds) => {
			this.#waitMs = milliseconds;
			this.#goOn.resolve();
			this.#goOn = Promise.withResolvers();
		},
		passTime: (seconds) => {
			this.#ahead += seconds * 1000;
		},
		requests: () => this.requests,
	};

	abstract answer(request: HttpRequest): Answer | Promise<Answer>;

	/** What the provider answers on this path when a test makes it fail. */
	abstract refusal(path: string, status: number, reason: string): ProviderError;

	/** Waits as long as a test asked for. */
	async takeTime(): Promise<void> {
		if (this.#waitMs === 0) return;
		await Promise.race([
			wait(this.#waitMs, undefined, { ref: false }),
			this.#goOn.promise,
		]);
	}

	/** The failure a test asked for this request, which is then used up. */
	failureOf(method: string, path: string): Failure["with"] | undefined {
		const index = this.#failures.findIndex(
			(failure) =>
				(failure.method ?? method) === method &&
				path.includes(failure.path ?? ""),
		);
		return index < 0 ? undefined : this.#failures.splice(index, 1)[0]?.with;
	}

	close(): void {
		this.mail.close();
	}
}

export interface ServeOptions {
	port?: number;
	host?: string;
	imapPort?: number;
	smtpPort?: number;
}

const bodyOf = async (request: IncomingMessage) => {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk);
	return Buffer.concat(chunks).toString();
};

/** Lets a stand-in listen, with its controls beside what the provider answers. */
export const serve = async (
	standIn: StandIn,
	{ port = 0, host = "127.0.0.1", imapPort = 0, smtpPort = 0 }: ServeOptions,
): Promise<{ origin: string; close: () => Promise<void> }> => {
	const control = (name: string, body: string): Answer => {
		const run = (
			standIn.controls as Record<
				string,
				((...args: unknown[]) => unknown) | undefined
			>
		)[name];
		if (run === undefined) throw new Error("no such control");
		return { status: 200, body: { result: run(...JSON.parse(body)) } };
	};

	const server = createServer(async (request, response) => {
		const { method = "GET", url = "/", headers } = request;
		const body = await bodyOf(request);
		const { pathname: path, searchParams: query } = new URL(
			`http://provider${url}`,
		);
		const isControl = url.startsWith(CONTROL_PATH);
		if (!isControl) await standIn.takeTime();
		const failure = isControl ? undefined : standIn.failureOf(method, path);
		if (failure === "LoseRequest") {
			standIn.requests.push({ method, path: url, status: failure });
			request.socket.destroy();
			return;
		}
		const answer = await Promise.resolve()
			.then(() => {
				if (isControl) return control(url.slice(CONTROL_PATH.length), body);
				if (typeof failure === "object") {
					throw standIn.refusal(path, failure.status, failure.reason);
				}
				return standIn.answer({ method, path, query, headers, body });
			})
			.catch(
				(error): Answer =>
					error instanceof ProviderError && !isControl
						? { status: error.status, body: error.body() }
						: // A mistake in a test or in here. The provider never answers this.
							{ status: 501, body: { error: String(error) } },
			);
		// A 501 means that no work was done, and the test has to see that.
		const isLost = failure === "LoseAnswer" && answer.status !== 501;
		if (!isControl) {
			const status = isLost ? failure : answer.status;
			standIn.requests.push({ method, path: url, status });
		}
		if (isLost) {
			request.socket.destroy();
			return;
		}
		response.writeHead(answer.status, {
			...(answer.body && { "content-type": "application/json" }),
			...(answer.location && { location: answer.location }),
		});
		response.end(answer.body && JSON.stringify(answer.body));
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, resolve);
	});
	await standIn.mail.listen(host, { imap: imapPort, smtp: smtpPort });
	const { port: bound } = server.address() as AddressInfo;
	return {
		origin: `http://127.0.0.1:${bound}`,
		close: () =>
			new Promise((resolve) => {
				standIn.close();
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
};
