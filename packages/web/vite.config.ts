import { webClientPreset } from "@remit/web-client/vite-preset";
import { defineConfig, mergeConfig } from "vite";

export default defineConfig(
	mergeConfig(webClientPreset({ entry: "src/main.tsx" }), {
		resolve: {
			alias: {
				// The web client still reads Microsoft's permissions with a function
				// that moved out of this package. The alias goes once the client reads
				// `grantedServices` instead (#1817, task 27).
				"@remit/mail-oauth-service": "mail-oauth-service-v1",
			},
		},
	}),
);
