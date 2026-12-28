/**
 * The stand-in for Microsoft that the source-built lane runs, and a person who
 * has a mailbox there. Its driver comes from another package, as in `google.ts`.
 */
import { connectFakeMicrosoft } from "../../fake-microsoft/src/client.js";
import { microsoftOrigin } from "./env.js";

export const microsoft = connectFakeMicrosoft(microsoftOrigin ?? "");

/** Somebody new at Microsoft. Their mailbox is on the Dovecot of the suite. */
export const addMicrosoftAccount = async (label: string): Promise<string> => {
	const email = `${label}-${Date.now()}@remit.test`;
	await microsoft.addAccount({ email });
	return email;
};
