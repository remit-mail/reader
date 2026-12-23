import type { SpamRequest } from "@remit/data-ports";
import { scanHtml } from "../html-scan.js";
import { TextWriter } from "../text-writer.js";

type SpamLink = SpamRequest["message"]["links"][number];

const MAX_LINKS = 100;

const URL_IN_TEXT = /https?:\/\/[^\s<>"')\]]+/gi;

/** The first anchors a reader can click, each with the text they see. */
const anchorsOf = (html: string): SpamLink[] => {
	const anchors: SpamLink[] = [];
	let current: { href: string; words: TextWriter } | undefined;
	const end = (): void => {
		if (!current) return;
		const { href, words } = current;
		anchors.push({ href, text: words.toString() });
		current = undefined;
	};
	scanHtml(html, {
		open: (name, { href }) => {
			current?.words.addSpace();
			if (name !== "a") return;
			end();
			if (href === undefined || anchors.length === MAX_LINKS) return;
			current = { href: href.trim(), words: new TextWriter(/\s+/g, 0) };
		},
		close: (name) => {
			current?.words.addSpace();
			if (name === "a") end();
		},
		text: (value) => current?.words.text(value),
	});
	end();
	return anchors;
};

/** Every anchor's href with the text the reader sees, then bare URLs in the text part. */
export const linksOf = (html: string, text: string): SpamLink[] => {
	const links = anchorsOf(html);
	const seen = new Set(links.map((link) => link.href));
	for (const url of text.match(URL_IN_TEXT) ?? []) {
		if (seen.has(url)) continue;
		seen.add(url);
		links.push({ href: url, text: url });
	}
	return links.slice(0, MAX_LINKS);
};
