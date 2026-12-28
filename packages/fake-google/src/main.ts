import { optionsFromEnv } from "@remit/fake-provider";
import { startFakeGoogle } from "./index.js";

const { ACCOUNT } = process.env;

const google = await startFakeGoogle(optionsFromEnv("GOOGLE_OAUTH"));
if (ACCOUNT) {
	// The same id every time, so that after a restart it is still the same person.
	await google.addAccount({ email: ACCOUNT, id: "100000000000000000001" });
}
process.stdout.write(`${google.origin}\n`);
