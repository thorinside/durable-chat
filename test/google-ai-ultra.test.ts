import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig } from "../src/config.ts";
import { openRuntime, setupProviders } from "../src/harness.ts";

const KIND = "google-ai-ultra";
const MODEL = "gemini-4-hydrogen";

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

test("the built-in Google AI Ultra kind defaults to Gemini 4 Hydrogen", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "dchat-google-config-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const configPath = join(dir, "config.yaml");
	writeFileSync(configPath, "{}\n");
	const config = resolveConfig({ configPath }, { DURABLE_PROVIDER: KIND });
	assert.equal(config.active.kind, KIND);
	assert.equal(config.model, MODEL);
});

test("a named Google AI Ultra provider lists Pi models and refreshes the saved Pi grant on dispatch", { timeout: 10_000 }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "dchat-google-ultra-"));
	const piAuth = join(dir, "pi-auth.json");
	const dpopKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" });
	const initial = {
		[KIND]: { type: "oauth", access: "expired-token", refresh: "synthetic-refresh", expires: 0, dpopKey },
		openai: { type: "api_key", key: "preserve-unrelated-key" },
	};
	writeFileSync(piAuth, JSON.stringify(initial), { mode: 0o600 });
	for (const [key, value] of Object.entries({ DURABLE_AUTH_FILE: piAuth, DCHAT_IPC_DIR: dir, PI_OFFLINE: "1" })) {
		const previous = process.env[key];
		process.env[key] = value;
		t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
	}
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const requests: string[] = [];
	t.mock.method(globalThis, "fetch", async (input, init) => {
		const url = String(input);
		const headers = new Headers(init?.headers);
		if (url === "https://oauth2.googleapis.com/token") {
			requests.push("refresh");
			const form = new URLSearchParams(String(init?.body));
			assert.equal(form.get("grant_type"), "refresh_token");
			assert.equal(form.get("refresh_token"), "synthetic-refresh");
			assert.ok(headers.has("dpop"));
			return Response.json({ access_token: "refreshed-token", expires_in: 3600 });
		}
		assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota");
		requests.push("generation");
		assert.equal(headers.get("authorization"), "Bearer refreshed-token");
		assert.equal(JSON.parse(String(init?.body)).model, MODEL);
		return geminiResponse();
	});

	const configPath = join(dir, "config.yaml");
	writeFileSync(configPath, `provider: faux\nproviders:\n  gemini: { kind: ${KIND} }\n`);
	let runtime = await openRuntime({ configPath, storePath: join(dir, "store.sqlite"), withMcp: false });
	try {
		assert.ok((await runtime.listModels()).items.some((item) => item.lookup === `gemini/${MODEL}`));
		await assert.rejects(setupProviders(resolveConfig({ configPath, provider: "gemini", model: "invalid-google-model" }, {})), /does not list model "invalid-google-model"/);
		assert.deepEqual(requests, [], "catalog browsing must not refresh OAuth");
		const switched = await runtime.switchProvider("gemini");
		runtime = switched.runtime;
		assert.equal(switched.error, undefined);
		const { root, context, harness } = runtime;
		const submission = await root.submit({ type: "input", content: "hello" }, context);
		harness.resume();
		const outcome = await submission.wait(context);
		assert.equal(outcome.status, "done", JSON.stringify(outcome));
		const entries = await root.entries({ order: "ascending" }, 100, undefined, context);
		assert.ok(entries.items.some((entry) => entry.model?.some((message) => message.role === "assistant" && message.provider === "gemini"
			&& message.content.some((block) => block.type === "text" && block.text === "hello back"))));
		assert.deepEqual(requests, ["refresh", "generation"]);
		const saved = JSON.parse(readFileSync(piAuth, "utf8"));
		assert.equal(saved[KIND].access, "refreshed-token");
		assert.deepEqual(saved[KIND].dpopKey, dpopKey);
		assert.equal(saved.gemini, undefined);
		assert.deepEqual(saved.openai, initial.openai);
	} finally { await runtime.close(); }
});
