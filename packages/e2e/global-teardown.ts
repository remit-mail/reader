/**
 * Removes the logins and the mail that a run made on a Remit that stays. The other
 * stacks go away as a whole. It knows them from the run's own list, so it can touch
 * nobody else's.
 */
import { ApiClient } from "./src/api.js";
import { baseUrl } from "./src/env.js";
import { emptyServerMailbox } from "./src/imap.js";
import { forgetMade, readMade } from "./src/state.js";

const removeLogin = async (email: string, cookie: string): Promise<void> => {
	const session = await fetch(`${baseUrl}/api/auth/token`, {
		headers: { cookie },
	});
	// A test removed this login itself.
	if (session.status === 401) return;
	const { token } = (await session.json()) as { token: string };
	const removed = await new ApiClient({ email, password: "", token }).request(
		"DELETE",
		"/me",
		{ confirmEmail: email },
	);
	if (!removed.ok) {
		throw new Error(`a login was not removed: ${removed.status}`);
	}
};

const globalTeardown = async (): Promise<void> => {
	const made = readMade();
	for (const one of made) {
		if (one.kind === "login") await removeLogin(one.email, one.cookie);
	}
	for (const one of made) {
		if (one.kind === "mailbox") await emptyServerMailbox(one.user);
	}
	forgetMade();
};

export default globalTeardown;
