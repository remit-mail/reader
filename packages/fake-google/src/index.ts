import { type Client, type ServeOptions, serve } from "@remit/fake-provider";
import { connectFakeGoogle, type FakeGoogle } from "./client.js";
import { Google } from "./google.js";
import type { MailStore } from "./types.js";

export * from "./client.js";

export interface RunningFakeGoogle extends FakeGoogle {
	origin: string;
	client: Client;
	close(): Promise<void>;
}

/** Starts a stand-in for Google on this machine. The README says what it does. */
export const startFakeGoogle = async ({
	client = {
		id: "fake-google.apps.googleusercontent.com",
		secret: "fake-google-secret",
	},
	mailStore,
	...options
}: ServeOptions & {
	client?: Client;
	mailStore?: MailStore;
} = {}): Promise<RunningFakeGoogle> => {
	const { origin, close } = await serve(new Google(client, mailStore), options);
	return { ...connectFakeGoogle(origin), origin, client, close };
};
