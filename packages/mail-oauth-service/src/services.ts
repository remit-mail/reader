import { AccountService } from "@remit/domain-enums";
import type { AccountServiceName } from "./provider.js";

export const orderServices = (
	services: readonly AccountServiceName[],
): AccountServiceName[] =>
	Object.values(AccountService).filter((service) => services.includes(service));
