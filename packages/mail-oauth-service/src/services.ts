import { AccountService } from "@remit/domain-enums";
import type { AccountProvider, AccountServiceName } from "./provider.js";

export const orderServices = (
	services: readonly AccountServiceName[],
): AccountServiceName[] =>
	Object.values(AccountService).filter((service) => services.includes(service));

/**
 * Whether the sign-in of an account brings its calendar and not its mail. Mail
 * that the person gave and turned off is still theirs to turn on.
 */
export const bringsNoMail = (
	{ signIn }: AccountProvider,
	account: {
		syncedServices: readonly AccountServiceName[];
		grantedScopes: readonly string[];
	},
): boolean =>
	!account.syncedServices.includes(AccountService.Mail) &&
	!signIn.servicesGranted(account.grantedScopes).includes(AccountService.Mail);
