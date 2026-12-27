import type { AddressTrustFlag } from "@remit/domain-enums";
import type { JunkRoleMailboxes } from "../folder-role.js";
import type {
	AddressItem,
	CreateAddressInput,
	CreateEnvelopeAddressInput,
	EnvelopeAddressItem,
	FlagsMergePatch,
	ResultList,
	UpdateAddressInput,
} from "../types.js";

export interface IAddressRepository {
	createAddress(input: CreateAddressInput): Promise<AddressItem>;
	upsertAddress(input: CreateAddressInput): Promise<AddressItem>;
	upsertCorrespondentAddress(input: CreateAddressInput): Promise<AddressItem>;
	upsertJunkAddress(input: CreateAddressInput): Promise<AddressItem>;
	/**
	 * `roles` covers every account under the message's config, resolved by the
	 * caller once per batch: this runs inside the per-message sync loop, and
	 * role resolution is deliberately uncached.
	 */
	reconcileJunkOnlyForMessage(
		messageId: string,
		roles: JunkRoleMailboxes,
	): Promise<void>;
	getAddress(accountConfigId: string, addressId: string): Promise<AddressItem>;
	getAddress(
		accountConfigId: string,
		addressIds: string[],
	): Promise<AddressItem[]>;
	updateAddress(
		accountConfigId: string,
		addressId: string,
		input: UpdateAddressInput,
	): Promise<AddressItem>;
	mergeFlags(
		accountConfigId: string,
		addressId: string,
		patch: FlagsMergePatch,
	): Promise<AddressItem>;
	promoteWellknownByUser(
		accountConfigId: string,
		addressId: string,
		now: number,
	): Promise<AddressItem>;
	demoteSenderTrust(
		accountConfigId: string,
		addressId: string,
		now: number,
	): Promise<AddressItem>;
	deleteAddress(accountConfigId: string, addressId: string): Promise<void>;
	incrementInboundCount(
		accountConfigId: string,
		addressId: string,
		now: number,
	): Promise<void>;
	incrementOutboundCount(
		accountConfigId: string,
		addressId: string,
		now: number,
	): Promise<void>;
	incrementReplyCount(
		accountConfigId: string,
		addressId: string,
		now: number,
	): Promise<void>;
	/**
	 * Ends a write of addresses that nothing else ties to the Remit account. The
	 * addresses go when it is being removed, and this throws.
	 */
	takeBackWhenRemoved(
		accountConfigId: string,
		addressIds: string[],
	): Promise<void>;
	deleteManyAddresses(
		accountConfigId: string,
		addressIds: string[],
	): Promise<void>;
	listSuggestedVips(input: {
		accountConfigId: string;
		limit?: number;
	}): Promise<AddressItem[]>;
	/**
	 * The account's addresses, most worth suggesting first: where the search term
	 * hit — the start of a value before the middle of one, and the display name
	 * before the local part, the domain and the whole address — then the account's
	 * standing for the sender, how much it corresponds with it, how recently, and
	 * the stored compound and id last so the order is total. Without a term every
	 * row scores the same match, so the remaining keys decide and the listing comes
	 * back by standing, correspondence and recency rather than alphabetically.
	 *
	 * An address met only in Junk is left out, and so is a no-reply or one-off
	 * address the account never wrote to (#1765). A search that spells such an
	 * address out whole still finds it, and a `flag` lists its no-reply senders.
	 */
	listByAccountConfig(input: {
		accountConfigId: string;
		/**
		 * Matched as a substring of the display name, the local part, the domain
		 * and the whole address, so `po`, `locatie`, `amsterdam`, `pocahondas.nl`
		 * and `amsterdam@pocahondas.nl` all resolve
		 * `Pocahondas locatie amsterdam <amsterdam@pocahondas.nl>`. A name outside
		 * ASCII (`Öz` for `Özcan Bakker`) resolves through the folded compound.
		 */
		search?: string;
		/** Only addresses whose flag of this name is set to `value: true`. */
		flag?: (typeof AddressTrustFlag)[keyof typeof AddressTrustFlag];
		cursor?: string;
		limit?: number;
	}): Promise<ResultList<AddressItem>>;
	/**
	 * Every address stored under the configuration, for a reader that must see
	 * the whole set: nothing is hidden, so a row the machine marked `junkOnly`
	 * still comes back with whatever the user decided about it. Ordered by
	 * `addressId`, which no write moves, so a page boundary cannot skip a row
	 * while message sync updates counts and timestamps underneath the read.
	 */
	listAllByAccountConfigPage(input: {
		accountConfigId: string;
		cursor?: string;
		limit?: number;
	}): Promise<ResultList<AddressItem>>;
	listAllByAccountConfig(accountConfigId: string): Promise<AddressItem[]>;
	/**
	 * Inbound messages counted across every address at a registrable domain or
	 * any subdomain of it: `example.com` counts `a@example.com` and
	 * `b@mail.example.com`.
	 */
	countInboundForDomain(
		accountConfigId: string,
		registrableDomain: string,
	): Promise<number>;
	countCategoryOverridesSince(
		accountConfigId: string,
		since: number,
	): Promise<number>;
	createEnvelopeAddress(
		input: CreateEnvelopeAddressInput,
	): Promise<EnvelopeAddressItem>;
	getEnvelopeAddress(envelopeAddressId: string): Promise<EnvelopeAddressItem>;
	getEnvelopeAddress(
		envelopeAddressIds: string[],
	): Promise<EnvelopeAddressItem[]>;
	deleteEnvelopeAddress(envelopeAddressId: string): Promise<void>;
	deleteManyEnvelopeAddresses(envelopeAddressIds: string[]): Promise<void>;
}
