/** An answer that says no, in the provider's own words. */
export abstract class ProviderError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}

	abstract body(): object;
}
