/**
 * Plain text as the HTML of a message. Kept apart from `quoted-message`, so a
 * new mail can use it without loading the HTML parser a quote needs.
 */
export const escapeHtml = (text: string): string =>
	text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");

export const splitLines = (text: string): string[] => text.split(/\r?\n/);

export const textToHtml = (text: string): string =>
	splitLines(text)
		.map((line) => `<p>${escapeHtml(line)}</p>`)
		.join("");
