import { QUEUE_BATCH_LIMIT } from "@remit/data-ports";

/**
 * Handles the mails of a bulk job in fixed groups of ten, and answers in their
 * order. The next group starts once the last mail of a group has ended, so the
 * ten stay in step: what they ask of the mail database at the same moment
 * travels in one call. What a group puts on the queue fits in one batch.
 */
export const inGroups = async <Mail, Outcome>(
	mails: readonly Mail[],
	handleGroup: (group: readonly Mail[]) => Promise<Outcome[]>,
): Promise<Outcome[]> => {
	const outcomes: Outcome[] = [];
	for (let next = 0; next < mails.length; next += QUEUE_BATCH_LIMIT) {
		const group = mails.slice(next, next + QUEUE_BATCH_LIMIT);
		outcomes.push(...(await handleGroup(group)));
	}
	return outcomes;
};

/**
 * Handles each mail of a bulk job, ten side by side. A mail that throws doesn't
 * stop the others.
 */
export const settleSideBySide = <Mail, Outcome>(
	mails: readonly Mail[],
	handle: (mail: Mail) => Promise<Outcome>,
): Promise<PromiseSettledResult<Outcome>[]> =>
	inGroups(mails, (group) =>
		Promise.allSettled(group.map((mail) => handle(mail))),
	);

/** The outcomes, or the first error: the one that one by one meets first. */
export const outcomesOf = <Outcome>(
	ended: readonly PromiseSettledResult<Outcome>[],
): Outcome[] =>
	ended.map((end) => {
		if (end.status === "rejected") throw end.reason;
		return end.value;
	});

/** As `settleSideBySide`, and throws the first error once all have ended. */
export const sideBySide = async <Mail, Outcome>(
	mails: readonly Mail[],
	handle: (mail: Mail) => Promise<Outcome>,
): Promise<Outcome[]> => outcomesOf(await settleSideBySide(mails, handle));
