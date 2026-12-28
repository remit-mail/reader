import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	type IImapConnection,
	RefusedForNowError,
} from "@remit/mailbox-service";
import { onConnection } from "./on-connection.js";

const lost = new Error("Connection not available");

/** Opens a new connection for each run. Each one fails and drops as told. */
const runs = async (
	outcomes: { fails?: Error; drops?: boolean }[],
): Promise<{ ran: number; released: number; error?: unknown }> => {
	let ran = 0;
	let released = 0;
	const error = await onConnection(
		{
			getConnection: async () =>
				({ isConnected: !outcomes[ran].drops }) as IImapConnection,
			release: async () => {
				released += 1;
			},
		},
		async () => {
			const { fails } = outcomes[ran];
			ran += 1;
			if (fails) throw fails;
		},
	).then(
		() => undefined,
		(thrown: unknown) => thrown,
	);
	return { ran, released, error };
};

describe("onConnection", () => {
	it("runs the work once more on a new connection when the first one drops", async () => {
		assert.deepEqual(await runs([{ fails: lost, drops: true }, {}]), {
			ran: 2,
			released: 2,
			error: undefined,
		});
	});

	it("ends when the second connection drops too", async () => {
		const dropped = { fails: lost, drops: true };
		assert.deepEqual(await runs([dropped, dropped, {}]), {
			ran: 2,
			released: 2,
			error: lost,
		});
	});

	it("takes an answer of the server as the end", async () => {
		const refused = new RefusedForNowError("too much for now");
		for (const answer of [
			{ fails: new Error("no such folder") },
			{ fails: refused, drops: true },
		]) {
			const { ran, error } = await runs([answer, {}]);
			assert.equal(ran, 1);
			assert.equal(error, answer.fails);
		}
	});
});
