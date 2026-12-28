import { webClientPreset } from "@remit/web-client/vite-preset";
import { defineConfig } from "vite";
import navigationDenylist from "./navigation-denylist.json" with {
	type: "json",
};

export default defineConfig(
	webClientPreset({
		entry: "src/main.tsx",
		release: process.env.REMIT_RELEASE || undefined,
		pwa: { enabled: true, navigationDenylist },
		runtimeConfig: {
			betterAuthEnabled: true,
			externalImageProxyUrl: "/api/image-proxy",
		},
	}),
);
