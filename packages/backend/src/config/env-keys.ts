export const optional = (
	env: NodeJS.ProcessEnv,
	key: string,
): string | undefined => env[key] || undefined;

export const required = (
	env: NodeJS.ProcessEnv,
	key: string,
	reason: string,
): string => {
	const value = optional(env, key);
	if (!value)
		throw new Error(`Refusing to start: ${key} is not set. ${reason}`);
	return value;
};
