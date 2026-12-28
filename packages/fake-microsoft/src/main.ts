import { optionsFromEnv } from "@remit/fake-provider";
import { startFakeMicrosoft } from "./index.js";

const { ACCOUNT } = process.env;

const microsoft = await startFakeMicrosoft(optionsFromEnv("MSOAUTH"));
if (ACCOUNT) {
	// The same id every time, so that after a restart it is still the same person.
	await microsoft.addAccount({
		email: ACCOUNT,
		id: "00000000-0000-0000-0000-000000000001",
	});
}
process.stdout.write(`${microsoft.origin}\n`);
