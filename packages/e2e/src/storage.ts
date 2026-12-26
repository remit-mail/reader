/**
 * The files of the deployment, for the one thing no public surface can do: lose
 * the stored text of a mail, as a disk that was put back from an old backup does.
 */
import { execFileSync } from "node:child_process";
import { compose } from "./mcp.js";

const REMOVE_TEXT = 'rm "$1"/accounts/*/"$2"/messages/"$3"/body.eml';

/** The source-built stack keeps its files on this host, the image stack in a volume. */
export const loseStoredText = (accountId: string, messageId: string): void => {
	const mail = [accountId, messageId];
	const onHost = process.env.E2E_STORAGE_PATH;
	if (onHost) {
		execFileSync("sh", ["-c", REMOVE_TEXT, "sh", onHost, ...mail]);
		return;
	}
	compose(
		...["exec", "-T", "backend", "sh", "-c", REMOVE_TEXT, "sh"],
		...["/data/storage", ...mail],
	);
};
