import { createModels, type AuthInteraction } from "@earendil-works/pi-ai";
import { googleAiUltraProvider } from "@earendil-works/pi-ai/providers/google-ai-ultra";
import { join, dirname } from "node:path";
import { PiAuthStore } from "./auth.ts";
import { defaultConfigPath } from "./config.ts";
import { PACKAGE_VERSION } from "./version.ts";

export const GOOGLE_ULTRA_LOGIN = "durable-chat auth login google-ai-ultra";

/** Google approves OAuth clients per app; never read Pi's own Google grant. */
export function googleUltraAuthStore(): PiAuthStore {
	const dir = dirname(defaultConfigPath({ XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }));
	return new PiAuthStore(join(dir, "google-ai-ultra-auth.json"));
}

export function googleUltraProvider() {
	const clientId = process.env.DURABLE_GOOGLE_AI_ULTRA_CLIENT_ID?.trim();
	const clientSecret = process.env.DURABLE_GOOGLE_AI_ULTRA_CLIENT_SECRET?.trim();
	if (!clientId || !clientSecret) {
		throw new Error(`Google AI Ultra requires a Google-approved OAuth client for Durable Chat. Set DURABLE_GOOGLE_AI_ULTRA_CLIENT_ID and DURABLE_GOOGLE_AI_ULTRA_CLIENT_SECRET, then run \`${GOOGLE_ULTRA_LOGIN}\`.`);
	}
	const provider = googleAiUltraProvider({ clientId, clientSecret });
	const oauth = provider.auth.oauth!;
	return {
		...provider,
		auth: { oauth: {
			...oauth,
			async toAuth(credential: Parameters<typeof oauth.toAuth>[0]) {
				const auth = await oauth.toAuth(credential);
				// Google expects the approved app's identity, not Pi's User-Agent.
				return { ...auth, headers: { ...auth.headers, "User-Agent": `durable-chat/${PACKAGE_VERSION}` } };
			},
			async refresh(...args: Parameters<typeof oauth.refresh>) {
				try { return await oauth.refresh(...args); }
				catch (error) {
					if (error instanceof Error && error.message.includes("Run /login")) {
						throw new Error(`Google AI Ultra sign-in expired or was revoked. Run \`${GOOGLE_ULTRA_LOGIN}\` again.`);
					}
					throw error;
				}
			},
		} },
	};
}

export async function loginGoogleUltra(interaction: AuthInteraction): Promise<void> {
	const provider = googleUltraProvider();
	const models = createModels({ credentials: googleUltraAuthStore() });
	models.setProvider(provider);
	await models.login(provider.id, "oauth", interaction);
}
