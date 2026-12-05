import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createConnection } from "node:net";
import { ownerAddress } from "../src/acp.ts";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { listMains } from "../src/acp.ts";
import { loadProjectReceipt, prepareProjectTarget } from "../src/project-state.ts";
import type { LaunchIntent } from "../src/project-launch-protocol.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
test("receipt host discovers only clean target configuration, reports exact readiness and closes on TERM", { timeout: 15_000 }, async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "project-host-")));
	const home = join(dir, "home"), cwd = join(dir, "project"), ipc = mkdtempSync("/tmp/dc-");
	let closeHost = async () => {};
	t.after(async () => {
		await closeHost();
		rmSync(ipc, { recursive: true, force: true });
		rmSync(dir, { recursive: true, force: true });
	});
	for (const path of [home, cwd, ipc, join(cwd, ".durable-chat"), join(cwd, ".pi")]) mkdirSync(path, { recursive: true, mode: 0o700 });
	writeFileSync(join(cwd, ".durable-chat/config.yaml"), "provider: faux\ncodemode: false\nmcp:\n  enabled: true\n  servers: [probe]\n", { mode: 0o600 });
	const observation = join(dir, "probe.json");
	const fixture = fileURLToPath(new URL("./fixtures/project-launch-entry.ts", import.meta.url));
	const probe = { command: process.execPath, args: [fixture, "probe", observation], env: { TARGET_SEEN: "${TARGET_AUTH}" } };
	writeFileSync(join(cwd, ".pi/mcp.json"), JSON.stringify({ mcpServers: { probe } }));
	const sourceMcp = join(dir, "must-not-select-source-mcp.json");
	writeFileSync(sourceMcp, JSON.stringify({ mcpServers: { probe: { ...probe, env: { SOURCE_SEEN: "${SOURCE_ONLY_AUTH}" } } } }));
	const options = { registryDir: join(home, ".local/share/durable-chat/project-launch") };
	const intent: LaunchIntent = {
		version: 1, launchId: randomUUID(), requestId: randomUUID(), challenge: "a".repeat(64), issuedAt: Date.now(), expiresAt: Date.now() + 60_000,
		audience: "https://control.invalid/mcp", creator: { kind: "apiKey", id: randomUUID() }, selectors: { projectId: randomUUID() },
		target: { workspaceId: randomUUID(), projectId: "", checkoutId: randomUUID(), runnerId: randomUUID(), cwd, routeRevision: "one" },
	};
	intent.target.projectId = intent.selectors.projectId;
	const receipt = await prepareProjectTarget(intent, { checkpoint: { conversationId: 1, entryId: 7 }, hash: "a".repeat(64), messages: [{ message: fauxAssistantMessage("historical context only"), projection: { version: 1, visibility: "assistant" } }] }, options);
	const child = spawn(process.execPath, [cli, "project", "host", "--launch-id", receipt.launchId], {
		cwd: dir, env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), DCHAT_IPC_DIR: ipc,
			DURABLE_STORE: join(dir, "must-not-create-source.sqlite"), DURABLE_CHAT_CONFIG: join(dir, "must-not-read-source.yaml"),
			DURABLE_MCP_CONFIG: sourceMcp, SOURCE_ONLY_AUTH: "fixture-source-only-auth", TARGET_AUTH: "fixture-target-auth",
			DCHAT_PROJECT_PROOF: "fixture-private-proof", TMUX: "stale-server", SUBSTRATE_EXECUTION_TOKEN: "fake-forbidden-token" },
		stdio: ["ignore", "pipe", "pipe"],
	});
	const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
	closeHost = async () => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await closed;
	};
	let errors = ""; child.stderr.on("data", (data) => { errors += String(data); });
	const first = await Promise.race([
		once(child.stdout, "data").then(([data]) => String(data)),
		once(child, "exit").then(([code]) => { throw new Error(`Temporary host exited before ready (${code}): ${errors}`); }),
	]);
	assert.match(first, /No live jobs/);
	assert.deepEqual(JSON.parse(readFileSync(observation, "utf8")), { sourceLeak: false, targetBound: true, forbiddenOverride: false, forbiddenProof: false });
	const observed = loadProjectReceipt(receipt.launchId, options);
	assert.equal(observed.stage, "ready");
	assert.equal(observed.mainId, receipt.mainId);
	assert.ok(observed.runtimeId);
	const mains = await listMains(ipc);
	assert.equal(mains.length, 1);
	assert.equal(mains[0]!.sessionId, receipt.mainId);
	assert.equal(mains[0]!.cwd, cwd);
	assert.equal(mains[0]!.projectLaunch?.runtimeId, observed.runtimeId);
	assert.equal(mains[0]!.agentAccessPrompt, undefined);
	const active = createConnection(ownerAddress(receipt.storePath, ipc));
	await once(active, "connect");
	const disconnected = once(active, "close");
	const exited = once(child, "exit"); child.kill("SIGTERM");
	assert.deepEqual(await exited, [0, null], errors);
	await disconnected;
	assert.deepEqual(await listMains(ipc), []);
});
