import type { SqliteHandle } from "./sqlite.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * An account used to read the mail of the last x months, and mail that got too old went
 * by itself. The migration to a fixed day (`sync_from_a_date`) sets the day of the
 * choice back, so the mail that went since then has to come back. The folders of such an
 * account are read once more from their newest mail down, as after an earlier day.
 *
 * It runs before that migration, which leaves no number behind, so it finds nothing
 * later on. A choice of today or yesterday needs nothing: mail had two days of room, in
 * whole days of UTC.
 */
export const readAgedMailAgain = (
	{ app, mail }: { app: SqliteHandle; mail: SqliteHandle },
	now: number,
): void => {
	const isNew = !app.sqlite
		.prepare("SELECT 1 FROM sqlite_master WHERE name = 'account_setting'")
		.get();
	if (isNew) return;
	const chosen = app.sqlite
		.prepare(
			`SELECT substr(name, instr(name, '#') + 1) AS accountId FROM account_setting
			WHERE name LIKE 'AccountSyncMonths#%' AND json_extract(value, '$.kind') = 'Number'
				AND json_extract(value, '$.value') > 0 AND updated_at < ?`,
		)
		.all(now - (now % DAY_MS) - DAY_MS) as { accountId: string }[];
	if (chosen.length === 0) return;
	mail.sqlite
		.prepare(
			`UPDATE mailbox SET uid_next = 1, highest_modseq = '0',
				last_sync_uid = CASE high_water_mark_uid WHEN 0 THEN 0 ELSE high_water_mark_uid + 1 END
			WHERE account_id IN (SELECT value FROM json_each(?))`,
		)
		.run(JSON.stringify(chosen.map(({ accountId }) => accountId)));
};
