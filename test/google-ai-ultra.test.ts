import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig } from "../src/config.ts";
import { googleUltraAuthStore, loginGoogleUltra } from "../src/google-ai-ultra.ts";
import { openRuntime, setupProviders } from "../src/harness.ts";
import { PACKAGE_VERSION } from "../src/version.ts";

const ID = "synthetic-client";
const SECRET = "synthetic-client-secret";
const MODEL = "gemini-4-hydrogen";
const KIND = "google-ai-ultra";

function geminiResponse(): Response {
	const events = [
		{ event_type: "step.start", index: 0, step: { type: "model_output" } },
		{ event_type: "step.delta", index: 0, delta: { type: "text", text: "hello back" } },
		{ event_type: "step.stop", index: 0 },
		{ event_type: "interaction.completed", interaction: { id: "synthetic", status: "completed" } },
	];
	return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

test("Google AI Ultra defaults to Gemini 4 Hydrogen and needs a separately approved client", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "dchat-google-config-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const configPath = join(dir, "config.yaml");
	writeFileSync(configPath, "{}\n");
	const config = resolveConfig({ configPath }, { DURABLE_PROVIDER: KIND });
	assert.equal(config.active.kind, KIND);
	assert.equal(config.model, MODEL);
	const prior = process.env.DURABLE_GOOGLE_AI_ULTRA_CLIENT_SECRET;
	delete process.env.DURABLE_GOOGLE_AI_ULTRA_CLIENT_SECRET;
	t.after(() => { if (prior !== undefined) process.env.DURABLE_GOOGLE_AI_ULTRA_CLIENT_SECRET = prior; });
	await assert.rejects(setupProviders(config), /Google-approved OAuth client.*auth login google-ai-ultra/);
});

test("Google sign-in and refresh use the approved client; a named runtime uses only the separate grant", { timeout: 10_000 }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "dchat-google-ultra-"));
	const piAuth = join(dir, "pi-auth.json");
	const piCredentials = JSON.stringify({ [KIND]: { type: "oauth", access: "pi-only", refresh: "pi-only", expires: 0 } });
	writeFileSync(piAuth, piCredentials);
	for (const [key, value] of Object.entries({
		DURABLE_AUTH_FILE: piAuth, XDG_CONFIG_HOME: dir, DCHAT_IPC_DIR: dir,
		DURABLE_GOOGLE_AI_ULTRA_CLIENT_ID: ID, DURABLE_GOOGLE_AI_ULTRA_CLIENT_SECRET: SECRET,
	})) {
		const previous = process.env[key];
		process.env[key] = value;
		t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
	}
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	let authUrl: URL;
	const requests: string[] = [];
	t.mock.method(globalThis, "fetch", async (input, init) => {
		const url = String(input);
		const headers = new Headers(init?.headers);
		if (url === "https://oauth2.googleapis.com/token") {
			const form = new URLSearchParams(String(init?.body));
			assert.equal(form.get("client_id"), ID);
			assert.equal(form.get("client_secret"), SECRET);
			assert.ok(headers.has("dpop"));
			const grant = form.get("grant_type");
			assert.ok(grant);
			requests.push(grant);
			if (grant === "authorization_code") {
				assert.equal(form.get("code"), "synthetic-code");
				assert.ok(form.get("code_verifier"));
				const claims = Buffer.from(JSON.stringify({
					iss: "https://accounts.google.com", aud: ID, nonce: authUrl.searchParams.get("nonce"), exp: Date.now() / 1000 + 3600,
				})).toString("base64url");
				return Response.json({ access_token: "signed-in", refresh_token: "ultra-refresh", expires_in: 3600,
					id_token: `header.${claims}.signature`, scope: "https://www.googleapis.com/auth/generative-language.peruserquota" });
			}
			assert.equal(grant, "refresh_token");
			assert.equal(form.get("refresh_token"), "ultra-refresh");
			return Response.json({ access_token: "refreshed", expires_in: 3600 });
		}
		assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota");
		assert.equal(headers.get("authorization"), "Bearer refreshed");
		assert.equal(headers.get("user-agent"), `durable-chat/${PACKAGE_VERSION}`);
		assert.equal(JSON.parse(String(init?.body)).model, MODEL);
		requests.push("generation");
		return geminiResponse();
	});
	await loginGoogleUltra({
		notify(event) { if (event.type === "auth_url") authUrl = new URL(event.url); },
		async prompt(prompt) {
			assert.equal(prompt.type, "manual_code");
			assert.equal(authUrl.searchParams.get("client_id"), ID);
			const callback = new URL(authUrl.searchParams.get("redirect_uri")!);
			callback.searchParams.set("state", authUrl.searchParams.get("state")!);
			callback.searchParams.set("code", "synthetic-code");
			return callback.href;
		},
	});
	const credentials = googleUltraAuthStore();
	const signedIn = await credentials.read(KIND);
	assert.ok(signedIn?.type === "oauth");
	assert.equal(signedIn.access, "signed-in");
	assert.equal(statSync(credentials.path).mode & 0o777, 0o600);
	await credentials.modify(KIND, async () => ({ ...signedIn, expires: 0 }));

	const configPath = join(dir, "config.yaml");
	writeFileSync(configPath, `provider: faux\nproviders:\n  gemini: { kind: ${KIND} }\n`);
	const runtime = await openRuntime({ configPath, storePath: join(dir, "store.sqlite"), withMcp: false });
	t.after(() => runtime.close());
	assert.ok((await runtime.listModels()).items.some((item) => item.lookup === `gemini/${MODEL}`));
	await assert.rejects(setupProviders(resolveConfig({ configPath, provider: "gemini", model: "invalid-google-model" }, {})), /does not list model "invalid-google-model"/);
	assert.deepEqual(requests, ["authorization_code"], "catalog browsing must not refresh OAuth");
	const switched = await runtime.switchProvider("gemini");
	assert.equal(switched.error, undefined);
	t.after(() => switched.runtime.close());
	const { root, context, harness } = switched.runtime;
	const submission = await root.submit({ type: "input", content: "hello" }, context);
	harness.resume();
	const outcome = await submission.wait(context);
	assert.equal(outcome.status, "done", JSON.stringify(outcome));
	const entries = await root.entries({ order: "ascending" }, 100, undefined, context);
	assert.ok(entries.items.some((entry) => entry.model?.some((message) => message.role === "assistant" && message.provider === "gemini"
		&& message.content.some((block) => block.type === "text" && block.text === "hello back"))));
	assert.deepEqual(requests, ["authorization_code", "refresh_token", "generation"]);
	const refreshed = await credentials.read(KIND);
	assert.ok(refreshed?.type === "oauth");
	assert.equal(refreshed.access, "refreshed");
	assert.deepEqual(refreshed.dpopKey, signedIn.dpopKey);
	assert.equal(await credentials.read("gemini"), undefined);
	assert.equal(readFileSync(piAuth, "utf8"), piCredentials);
});
