import type { CalendarSignIn } from "@remit/backend/calendar-refresh";
import { AccountOvertakenError } from "@remit/data-ports/errors";
import { AccountService } from "@remit/domain-enums";
import { AccessTokenRefusedError } from "@remit/mail-oauth-service";
import {
	hasSignInEnded,
	resolveAccessToken,
} from "@remit/mailbox-service/account-credentials";
import type { ProcessContext } from "./context.js";
import { buildLifecycleDeps } from "./with-oauth-lifecycle-deps.js";

/** An account that keeps getting another sign-in goes back to the queue. */
const MAX_RUNS = 10;

/** An access token for the calendar of this sign-in. */
export type CalendarTokenOf = (
	signIn: CalendarSignIn,
	fresh?: boolean,
) => Promise<string>;

/**
 * Runs `work` with access tokens for the calendar of an account. Null when the
 * sign-in ended. The token is off the account then, and only the person can go
 * on, so the queue doesn't try again.
 *
 * `work` runs again when the provider refused the access token, because only
 * another refresh tells if the sign-in ended, and when the person signed in again
 * meanwhile. So it has to read the account itself.
 */
export const withCalendarToken = async <T>(
	accountId: string,
	{ client, oauth, log }: ProcessContext,
	work: (tokenOf: CalendarTokenOf) => Promise<T>,
): Promise<T | null> => {
	const deps = buildLifecycleDeps(client.secrets, client.account, oauth);
	let given: string | undefined;
	let refused: string | undefined;
	const tokenOf: CalendarTokenOf = async (signIn, fresh) => {
		const { accessToken } = await resolveAccessToken(
			accountId,
			AccountService.Calendar,
			{ ...signIn, refused, fresh },
			deps,
		);
		given = accessToken;
		return accessToken;
	};
	const run = (left: number): Promise<T> =>
		work(tokenOf).catch((error: unknown) => {
			if (left === 1) throw error;
			if (error instanceof AccountOvertakenError) return run(left - 1);
			if (!(error instanceof AccessTokenRefusedError) || refused) throw error;
			refused = given;
			return run(left - 1);
		});
	return run(MAX_RUNS).catch((error: unknown) => {
		if (hasSignInEnded(error)) {
			log.warn(
				{ accountId, errorCode: error.error.code },
				"The sign-in for this calendar has ended",
			);
			return null;
		}
		throw error;
	});
};
