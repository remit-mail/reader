import { domainToASCII, domainToUnicode } from "node:url";
import type {
	AddressItem,
	FlagsMergePatch,
	IAddressRepository,
} from "@remit/data-ports";
import { deriveAddressId } from "@remit/data-ports/id";

/**
 * The same address with its domain in the other spelling: `xn--…` for a decoded
 * one, decoded for `xn--…`. The conversion also normalizes, so a domain that
 * doesn't convert back is another domain, which may only look the same.
 */
const inOtherSpelling = (email: string): string | undefined => {
	const domainAt = email.lastIndexOf("@") + 1;
	const domain = email.slice(domainAt);
	const ascii = domainToASCII(domain);
	const [other, back] =
		ascii === domain
			? [domainToUnicode(domain), domainToASCII]
			: [ascii, domainToUnicode];
	if (other === domain || back(other) !== domain) return undefined;
	return email.slice(0, domainAt) + other;
};

/** Whether two addresses are the same one, in either spelling of the domain. */
export const isSameAddress = (left: string, right: string): boolean => {
	const [one, two] = [left.toLowerCase(), right.toLowerCase()];
	return one === two || inOtherSpelling(one) === two;
};

/**
 * The address book's row for a sender. The book is filled from the envelope,
 * which mostly has an international domain in ASCII, where the parsed mail has
 * it decoded. So both spellings are looked up and the one asked for goes first.
 * When both have a row, the other one adds the choices that the first doesn't
 * have. A block there doesn't undo "never spam" here, and `wellknown` is earned,
 * not chosen, so it stays with its own row.
 */
export const findSender = async (
	addressService: Pick<IAddressRepository, "getAddress">,
	accountConfigId: string,
	fromEmail: string,
): Promise<AddressItem | undefined> => {
	const email = fromEmail.toLowerCase();
	const addressId = deriveAddressId(accountConfigId, email);
	const other = inOtherSpelling(email);
	const rows = await addressService.getAddress(
		accountConfigId,
		other ? [addressId, deriveAddressId(accountConfigId, other)] : [addressId],
	);
	const own = rows.find((row) => row.addressId === addressId);
	const second = rows.find((row) => row !== own);
	if (!own || !second) return own ?? second;
	return {
		...own,
		flags: {
			...second.flags,
			wellknown: undefined,
			blocked: own.flags?.neverSpam?.value ? undefined : second.flags?.blocked,
			...own.flags,
		},
	};
};

/**
 * Set or clear a person's choices for a sender on the given row, and on the row
 * of the other spelling when there is one, so that {@link findSender} never
 * meets an older choice there.
 */
export const mergeSenderFlags = async (
	addressService: Pick<IAddressRepository, "getAddress" | "mergeFlags">,
	accountConfigId: string,
	sender: Pick<AddressItem, "addressId" | "normalizedEmail">,
	patch: FlagsMergePatch,
): Promise<AddressItem> => {
	const other = inOtherSpelling(sender.normalizedEmail);
	const rows = other
		? await addressService.getAddress(accountConfigId, [
				deriveAddressId(accountConfigId, other),
			])
		: [];
	for (const { addressId } of rows) {
		await addressService.mergeFlags(accountConfigId, addressId, patch);
	}
	return addressService.mergeFlags(accountConfigId, sender.addressId, patch);
};
