import type { SharedControls } from "@remit/fake-provider/client";

export type * from "@remit/fake-provider/client";

export interface MicrosoftAccount {
	email: string;
	/** Microsoft's own id of the person, the `oid`. */
	id?: string;
	/** At Outlook.com, and not in an organisation. */
	isPersonal?: boolean;
	/** What the person signs in with, when it isn't their address. */
	userName?: string;
}

/** What a test can ask of the stand-in, and what Microsoft itself has no call for. */
export interface Controls extends SharedControls {
	addAccount(account: MicrosoftAccount): void;
	/**
	 * The person or their administrator switches IMAP or SMTP off, or on again.
	 * Then a token that is good lets nobody in.
	 */
	switchServer(account: string, server: "imap" | "smtp", isOn: boolean): void;
	/** An administrator can stop Microsoft from storing sent mail in Sent. */
	saveSentCopies(account: string, isOn: boolean): void;
}
