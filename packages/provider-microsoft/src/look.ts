import type { ProviderLook } from "@remit/mail-oauth-service";

export const MICROSOFT_LOOK: ProviderLook = {
	logo: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 21 21"><path fill="#f25022" d="M1 1h9v9H1z"/><path fill="#00a4ef" d="M1 11h9v9H1z"/><path fill="#7fba00" d="M11 1h9v9h-9z"/><path fill="#ffb900" d="M11 11h9v9h-9z"/></svg>`,
	description: "Outlook.com and Microsoft 365.",
	pages: ["Allow what Remit asks for, or it can't show your mail."],
};
