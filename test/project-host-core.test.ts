import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { prepareProjectTarget } from "../src/project-state.ts";
import type { LaunchIntent } from "../src/project-launch-protocol.ts";

for (const presentation of ["tty", "pipe"] as const) test(`real receipt host, ${presentation}: Core telemetry isolated from runtime, no daemon, safe stop`, { timeout: 20_000 }, async (t) => {
	const dir = realpathSync(mkdtempSync("/tmp/dhcp-")), home = join(dir, "home"), cwd = join(dir, "project"), ipc = join(dir, "ipc"), socket = join(dir, "core.sock");
	for (const path of [home, ipc, join(cwd, ".durable-chat")]) mkdirSync(path, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	writeFileSync(join(cwd, ".durable-chat/config.yaml"), "provider: faux\ncodemode: false\nmcp:\n  enabled: false\n", { mode: 0o600 });
	const server = createServer(() => assert.fail("Core status must never connect"));
	await new Promise<void>((resolve) => server.listen(socket, resolve)); chmodSync(socket, 0o600);
	let stop = async () => {};
	t.after(async () => { await stop(); await new Promise<void>((resolve) => server.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); });
	const intent: LaunchIntent = { version: 1, launchId: randomUUID(), requestId: randomUUID(), challenge: "a".repeat(64), issuedAt: Date.now(), expiresAt: Date.now() + 60_000,
		audience: "https://control.invalid/mcp", creator: { kind: "apiKey", id: randomUUID() }, selectors: { projectId: randomUUID() },
		target: { workspaceId: randomUUID(), projectId: "", checkoutId: randomUUID(), runnerId: randomUUID(), cwd, routeRevision: "one" } };
	intent.target.projectId = intent.selectors.projectId;
	const receipt = await prepareProjectTarget(intent, { checkpoint: { conversationId: 1, entryId: 7 }, hash: "a".repeat(64), messages: [{ message: fauxAssistantMessage("fixture history"), projection: { version: 1, visibility: "assistant" } }] }, { registryDir: join(home, ".local/share/durable-chat/project-launch") });
	const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", new URL("./fixtures/core-host.ts", import.meta.url).pathname, receipt.launchId, presentation], {
		cwd, env: { PATH: "/usr/bin:/bin", HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"), DCHAT_IPC_DIR: ipc,
			HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: socket, HC_SOCKET: "/foreign-selector", HC_SESSION: "not-config", HC_UNKNOWN: "never-forward",
			SOURCE_ONLY_AUTH: "source-secret-never-emit", DURABLE_STORE: join(dir, "never-open-source.sqlite") },
		stdio: ["pipe", "pipe", "pipe", "ipc"],
	});
	const closed = once(child, "close");
	stop = async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await closed; };
	let stdout = "", stderr = "", observers = 0;
	const listeners = new Set<() => void>();
	child.stdout!.on("data", (data) => { stdout += data; for (const notify of listeners) notify(); });
	child.stderr!.on("data", (data) => { stderr += data; });
	child.on("message", () => { observers++; for (const notify of listeners) notify(); });
	child.on("exit", () => { for (const notify of listeners) notify(); });
	const wait = (predicate: () => boolean) => new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => finish(new Error(`Fixture deadline: ${stderr}`)), 10_000);
		const finish = (error?: Error) => { clearTimeout(timer); listeners.delete(check); error ? reject(error) : resolve(); };
		const check = () => { if (predicate()) finish(); else if (child.exitCode !== null || child.signalCode !== null) finish(new Error(`Early fixture exit: ${stderr}`)); };
		listeners.add(check); check();
	});
	if (presentation === "tty") {
		await wait(() => stdout.includes("\x1b]7501;state=idle:app=dchat\x1b\\") && observers > 0);
		child.send("working"); await wait(() => stdout.includes("\x1b]7501;state=working:app=dchat\x1b\\"));
		child.send("idle"); await wait(() => (stdout.match(/\x1b\]7501;state=idle:app=dchat\x1b\\/g) ?? []).length === 2);
	} else { await wait(() => stdout.includes("No live jobs.")); assert.equal(observers, 0); }
	child.kill("SIGTERM"); const [code, signal] = await closed; assert.equal(code, 0, stderr); assert.equal(signal, null, stderr);
	const frames = stdout.match(/\x1b\]7501;[^\x1b]*\x1b\\/g) ?? [];
	// pi-tui's normal support query is not a status report; no unknown frame is exempted.
	const query = "\x1b]7501;?\x1b\\";
	assert.equal(frames.filter((frame) => frame === query).length, presentation === "tty" ? 1 : 0);
	const reports = frames.filter((frame) => frame !== query);
	assert.deepEqual(reports, presentation === "tty" ? ["\x1b]7501;state=idle:app=dchat\x1b\\", "\x1b]7501;state=working:app=dchat\x1b\\", "\x1b]7501;state=idle:app=dchat\x1b\\"] : []);
	assert.equal((stdout + stderr).includes("source-secret-never-emit"), false);
});
