import type { SpamRequest } from "@remit/data-ports";
import { scanHtml } from "../html-scan.js";

type SpamLink = SpamRequest["message"]["links"][number];

const MAX_LINKS = 100;

const ENTITIES: Readonly<Record<string, string>> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
};

const visibleText = (written: string): string =>
	written
		.replace(/&(#\d{1,7}|[a-z]+);/gi, (entity, name: string) => {
			if (!name.startsWith("#")) return ENTITIES[name.toLowerCase()] ?? entity;
			const codePoint = Number(name.slice(1));
			return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity;
		})
		.replace(/\s+/g, " ")
		.trim();

const URL_IN_TEXT = /https?:\/\/[^\s<>"')\]]+/gi;

/** The first anchors a reader can click, each with the text they see. */
const anchorsOf = (html: string): SpamLink[] => {
	const anchors: SpamLink[] = [];
	let current: SpamLink | undefined;
	const write = (value: string): void => {
		if (current) current.text += value;
	};
	scanHtml(
		html,
		{
			open: (name, { href }) => {
				write(" ");
				if (name !== "a" || href === undefined) return;
				if (anchors.length < MAX_LINKS)
					current ??= { href: href.trim(), text: "" };
			},
			close: (name) => {
				write(" ");
				if (name !== "a" || !current) return;
				anchors.push({ ...current, text: visibleText(current.text) });
				current = undefined;
			},
			text: write,
		},
		{ decodeEntities: false },
	);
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
