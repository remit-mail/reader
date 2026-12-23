/**
 * A copy of all mail comes back as a ZIP (#1760). The account worker writes the
 * archive and the backend serves it, so this is the one place that shows both
 * read the same storage and that the link opens without a sign-in.
 */
import { ApiClient, waitFor } from "../src/api.js";
import { expect, test } from "../src/fixtures.js";
import { readRunState } from "../src/state.js";

test("a finished copy of all mail downloads as a ZIP", async () => {
	const api = new ApiClient(readRunState());

	const created = await api.request("POST", "/me/export");
	expect(created.status).toBe(202);
	const { exportId } = (await created.json()) as { exportId: string };

	const { state, downloadUrl } = await waitFor(
		async () => {
			const response = await api.request("GET", `/me/export/${exportId}`);
			expect(response.status).toBe(200);
			return (await response.json()) as { state: string; downloadUrl?: string };
		},
		(copy) => copy.state === "Ready" || copy.state === "Failed",
		{ what: "the copy of all mail" },
	);
	expect(state).toBe("Ready");

	const download = await fetch(downloadUrl as string);
	expect(download.status).toBe(200);
	expect(download.headers.get("content-type")).toBe("application/zip");
	const archive = Buffer.from(await download.arrayBuffer());
	expect(archive.subarray(0, 2).toString()).toBe("PK");
	expect(archive.includes("/INBOX/")).toBe(true);
	expect(archive.includes(".eml")).toBe(true);
});
