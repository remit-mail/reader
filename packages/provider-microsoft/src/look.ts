import type { ProviderLook } from "@remit/mail-oauth-service";

export const MICROSOFT_LOOK: ProviderLook = {
	logo: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 21 21"><path fill="#f25022" d="M1 1h9v9H1z"/><path fill="#00a4ef" d="M1 11h9v9H1z"/><path fill="#7fba00" d="M11 1h9v9h-9z"/><path fill="#ffb900" d="M11 11h9v9h-9z"/></svg>`,
	description: "Mail and calendar of Outlook.com and Microsoft 365.",
	pages: [
		// https://support.microsoft.com/en-us/office/pop-imap-and-smtp-settings-for-outlook-com-d088b986-291d-42b8-9564-9c414e2aa040
		'With Outlook.com, Hotmail or Live, first let apps use IMAP. At outlook.com, open Settings, then "Mail", then "Forwarding and IMAP".',
		"Allow what Remit asks for, or it can't show what you picked.",
	],
	// An administrator can switch it off for a mailbox:
	// https://learn.microsoft.com/en-us/exchange/recipients-in-exchange-online/manage-user-mailboxes/managing-email-apps-for-user-mailboxes
	mailHelp:
		'IMAP may be off for you. With Outlook.com, Hotmail or Live, let apps use IMAP: at outlook.com, open Settings, then "Mail", then "Forwarding and IMAP". With an account of work or school, ask your administrator to turn IMAP on. Then sign in again.',
};
