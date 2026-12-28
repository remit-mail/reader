/** A host's fetch rejects with this for an address that the server may not reach. */
export class AddressRefused extends Error {
	override name = "AddressRefused";
}
