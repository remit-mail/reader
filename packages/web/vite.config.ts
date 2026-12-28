import { webClientPreset } from "@remit/web-client/vite-preset";
import { mergeConfig } from "vite";
import navigationDenylist from "./navigation-denylist.json" with {
	type: "json",
};

export default mergeConfig(
	webClientPreset({
		entry: "src/main.tsx",
		release: process.env.REMIT_RELEASE || undefined,
		pwa: { enabled: true, navigationDenylist },
		runtimeConfig: {
			betterAuthEnabled: true,
			externalImageProxyUrl: "/api/image-proxy",
		},
	}),
	// CORS adds `Vary: Origin`, and then the service worker misses its saved scripts.
	{ preview: { cors: false } },
);
