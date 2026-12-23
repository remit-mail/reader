import { startFakeGoogle } from "./index.js";

const { PORT, HOST, GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET } =
	process.env;

const { origin } = await startFakeGoogle({
	...(PORT && { port: Number(PORT) }),
	...(HOST && { host: HOST }),
	...(GOOGLE_OAUTH_CLIENT_ID &&
		GOOGLE_OAUTH_CLIENT_SECRET && {
			client: {
				id: GOOGLE_OAUTH_CLIENT_ID,
				secret: GOOGLE_OAUTH_CLIENT_SECRET,
			},
		}),
});
process.stdout.write(`${origin}\n`);
