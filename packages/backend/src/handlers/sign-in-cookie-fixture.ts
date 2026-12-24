/** What the browser that started this sign-in sends along to the callback. */
export const cookieOfStart = (state: string): string => {
	const { nonce } = JSON.parse(
		Buffer.from(state.split(".")[0], "base64url").toString("utf8"),
	) as { nonce: string };
	return `__Host-remit-sign-in-${nonce}=1`;
};
