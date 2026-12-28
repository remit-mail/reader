import assert from "node:assert/strict";
import { it } from "node:test";
import { LOST_AFTER_MILLIS } from "./change-mail.js";
import { queueOrganizeJob, readOrganizeJob } from "./organize-job.js";
import {
	openStore,
	recordingQueue,
	seedAccount,
} from "./test-helpers/test-store.js";

it("ends a job that nothing happened to for an hour, and leaves one that has ended", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const store = await openStore();
	t.after(() => store.close());
	const { accountConfigId } = await seedAccount(store);
	const jobs = store.organizeJobRequest;
	const start = () =>
		queueOrganizeJob(
			{
				organizeJobRequest: jobs,
				queue: recordingQueue(),
				logger: { info: () => {} },
			},
			{ accountConfigId, userId: "user-1", filterId: "filter-1" },
		);
	const [stuck, done] = [await start(), await start()];
	await jobs.update(stuck.organizeJobId, { state: "Running" });
	await jobs.update(done.organizeJobId, { state: "Complete" });
	const states = async () => [
		(await readOrganizeJob(jobs, stuck.organizeJobId)).state,
		(await readOrganizeJob(jobs, done.organizeJobId)).state,
	];

	t.mock.timers.tick(LOST_AFTER_MILLIS);
	assert.deepEqual(await states(), ["Running", "Complete"]);

	t.mock.timers.tick(1);
	assert.deepEqual(await states(), ["Failed", "Complete"]);
	assert.notEqual((await jobs.get(stuck.organizeJobId)).errorMessage, "");
});
