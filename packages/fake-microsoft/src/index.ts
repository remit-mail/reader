import { type Client, type ServeOptions, serve } from "@remit/fake-provider";
import { connectFakeMicrosoft, type FakeMicrosoft } from "./client.js";
import { Microsoft } from "./microsoft.js";
import type { MailStore } from "./types.js";

export * from "./client.js";

export interface RunningFakeMicrosoft extends FakeMicrosoft {
	origin: string;
	client: Client;
	close(): Promise<void>;
}

/** Starts a stand-in for Microsoft on this machine. The README says what it does. */
export const startFakeMicrosoft = async ({
	client = { id: "fake-microsoft-client", secret: "fake-microsoft-secret" },
	mailStore,
	...options
}: ServeOptions & {
	client?: Client;
	mailStore?: MailStore;
} = {}): Promise<RunningFakeMicrosoft> => {
	const { origin, close } = await serve(
		new Microsoft(client, mailStore),
		options,
	);
	return { ...connectFakeMicrosoft(origin), origin, client, close };
};
