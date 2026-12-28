/**
 * Removes the logins and the mail that a run made on a Remit that stays. The other
 * stacks go away as a whole. It knows them from the run's own list, so it can touch
 * nobody else's.
 */
import { ApiClient, login } from "./src/api.js";
import { emptyServerMailbox } from "./src/imap.js";
import { takeMade } from "./src/state.js";

const globalTeardown = async (): Promise<void> => {
	const made = takeMade();
	// A test can remove its login and sign up again with the same address.
	const logins = new Map(
		made.flatMap((one) =>
			one.kind === "login" ? [[one.email, one.password]] : [],
		),
	);
	for (const [email, password] of logins) {
		const token = await login({ email, password });
		const client = new ApiClient({ email, password, token });
		const removed = await client.request("DELETE", "/me", {
			confirmEmail: email,
		});
		if (!removed.ok) {
			throw new Error(`a login was not removed: ${removed.status}`);
		}
	}
	for (const one of made) {
		if (one.kind === "mailbox") await emptyServerMailbox(one.user);
	}
};

export default globalTeardown;
