import pMap from "p-map";

const MAILS_SIDE_BY_SIDE = 10;

/**
 * Handles the mails of a bulk job ten side by side, and answers in their order.
 * What they ask of the mail database at the same moment travels in one call.
 *
 * A mail that throws doesn't stop the others. Once all have ended, the error of
 * the first of them is thrown: the one that handling them one by one meets first.
 */
export const sideBySide = async <Mail, Outcome>(
	mails: readonly Mail[],
	handle: (mail: Mail) => Promise<Outcome>,
): Promise<Outcome[]> => {
	const ended = await pMap(
		mails,
		(mail) => Promise.allSettled([handle(mail)]),
		{
			concurrency: MAILS_SIDE_BY_SIDE,
		},
	);
	return ended.map(([end]) => {
		if (end.status === "rejected") throw end.reason;
		return end.value;
	});
};
