import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HerdrObservation, reportArgs, releaseArgs, type HerdrFixtureEvent } from "./fixtures/herdr-observation.ts";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { prepareProjectTarget, loadProjectReceipt } from "../src/project-state.ts";
import { projectHerdrEnvironment, projectHostEnvironment } from "../src/project-host.ts";
import type { LaunchIntent } from "../src/project-launch-protocol.ts";

/** Exact closed record, not a filter: every extra field/line/raw subprocess byte remains a failure. */
function assertHostStderr(actual: string, launchId: string, pid: number, invalidMetadata = false): void {
	const warning = invalidMetadata ? "Herdr reporting disabled: invalid pane reporting metadata.\n" : "";
	const lifecycle = { type: "projectHostLifecycle", launchId, pid, state: "stopping", reason: "signal", signal: "SIGTERM" };
	assert.equal(actual, warning + JSON.stringify(lifecycle) + "\n", "only the known diagnostic and exact finite lifecycle record may escape; never private subprocess stderr");
}

test("headless stderr assertion rejects unknown/private fields and arbitrary extra output", () => {
	const lifecycle = { type: "projectHostLifecycle", launchId: "owned-fixture", pid: 1, state: "stopping", reason: "signal", signal: "SIGTERM" };
	const valid = JSON.stringify(lifecycle) + "\n";
	assertHostStderr(valid, "owned-fixture", 1);
	for (const invalid of [valid + "private fake CLI failure\n", valid + "{}\n", valid + "\n",
		JSON.stringify({ ...lifecycle, privatePayload: "not-allowed" }) + "\n",
		JSON.stringify({ ...lifecycle, reason: "unknown" }) + "\n",
		JSON.stringify({ ...lifecycle, pid: 2 }) + "\n"])
		assert.throws(() => assertHostStderr(invalid, "owned-fixture", 1));
});

for (const mode of ["success", "unavailable", "invalid"] as const) {
	test(`actual receipt host: optional Herdr ${mode}, clean explicit telemetry context and own-source release`, { timeout: 15_000 }, async (t) => {
		const dir = realpathSync(mkdtempSync("/tmp/dhb-")), home = join(dir, "home"), cwd = join(dir, "project"), ipc = join(dir, "ipc");
		for (const path of [home, cwd, ipc, join(cwd, ".durable-chat")]) mkdirSync(path, { recursive: true, mode: 0o700 });
		const server = createServer(), socket = join(dir, "sock ' literal"), bin = join(dir, "herdr ' literal.mjs"), log = join(dir, "events");
		await new Promise<void>((resolve) => server.listen(socket, resolve)); chmodSync(socket, 0o600);
		const expected = mode === "success" ? [reportArgs("idle"), reportArgs("working"), reportArgs("idle"), releaseArgs] : mode === "unavailable" ? [reportArgs("idle"), releaseArgs] : [];
		const observation = new HerdrObservation(expected, mode === "unavailable" ? 1 : 0, t.signal);
		let passed = false, stop = async () => {};
		t.after(async () => {
			if (!passed) {
				// Test-runner diagnostics survive disposable-file cleanup. Never retain raw env or output.
				let fakeInvocations: unknown;
				try { const rows = readFileSync(log, "utf8").slice(0, 16_384).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)); fakeInvocations = { count: rows.length, args: rows.slice(0, 8).map((row) => row.args) }; }
				catch { fakeInvocations = "unavailable or outside diagnostic bound"; }
				t.diagnostic(`Herdr fixture evidence before cleanup: ${JSON.stringify({ observation: JSON.parse(observation.describe()), fakeInvocations })}`);
			}
			await stop();
			await new Promise<void>((resolve) => server.close(() => resolve())); rmSync(dir, { recursive: true, force: true });
		});
		writeFileSync(log, "");
		writeFileSync(bin, `#!${process.execPath}\nimport fs from 'node:fs';fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({args:process.argv.slice(2),env:process.env})+'\\n');process.stderr.write(${JSON.stringify(mode === 'unavailable' ? 'private fake CLI failure' : '')});process.exit(${mode === "unavailable" ? 1 : 0});\n`, { mode: 0o700 });
		const executable = bin;
		writeFileSync(join(cwd, ".durable-chat/config.yaml"), "provider: faux\ncodemode: false\nmcp:\n  enabled: false\n", { mode: 0o600 });
		const intent: LaunchIntent = { version: 1, launchId: randomUUID(), requestId: randomUUID(), challenge: "a".repeat(64), issuedAt: Date.now(), expiresAt: Date.now() + 60_000,
			audience: "https://control.invalid/mcp", creator: { kind: "apiKey", id: randomUUID() }, selectors: { projectId: randomUUID() },
			target: { workspaceId: randomUUID(), projectId: "", checkoutId: randomUUID(), runnerId: randomUUID(), cwd, routeRevision: "one" } };
		intent.target.projectId = intent.selectors.projectId;
		const options = { registryDir: join(home, ".local/share/durable-chat/project-launch") };
		const receipt = await prepareProjectTarget(intent, { checkpoint: { conversationId: 1, entryId: 7 }, hash: "a".repeat(64), messages: [{ message: fauxAssistantMessage("completed history"), projection: { version: 1, visibility: "assistant" } }] }, options);
		const env = { PATH: ".:relative::/tmp:/usr/bin:/bin", HOME: home, XDG_CONFIG_HOME: join(home, ".config"), DCHAT_IPC_DIR: ipc,
			HERDR_ENV: "1", HERDR_PANE_ID: mode === "invalid" ? "--source=foreign" : "w1:p2", HERDR_SOCKET_PATH: socket, HERDR_BIN_PATH: executable,
			HERDR_PRIVATE_UNKNOWN: "never-forward", SOURCE_ONLY_AUTH: "never-forward", OPENAI_API_KEY: "fixture-never-forward",
			DURABLE_CHAT_CONFIG: join(dir, "never-read-source.yaml"), DURABLE_STORE: join(dir, "never-open-source.sqlite"),
			DCHAT_PROJECT_PROOF: "never-forward", SUBSTRATE_EXECUTION_TOKEN: "never-forward", TMUX: "stale-server" };
		const safe = projectHerdrEnvironment({ ...env, HERDR_PANE_ID: "w1:p2" })!;
		assert.equal(safe.PATH, "/usr/bin:/bin");
		assert.equal(projectHerdrEnvironment({}), undefined);
		assert.equal(projectHerdrEnvironment({ ...env, HERDR_PANE_ID: "w1:p2", PATH: ".:relative::/tmp" })!.PATH, "/usr/bin:/bin");
		assert.equal(projectHerdrEnvironment({ ...env, HERDR_PANE_ID: "w1:p2", HERDR_BIN_PATH: undefined })!.HERDR_BIN_PATH, undefined);
		if (mode === "invalid") {
			const diagnostics = t.mock.method(process.stderr, "write", () => true);
			for (const change of [
				{ HERDR_ENV: "0" }, { HERDR_PANE_ID: undefined }, { HERDR_PANE_ID: "w1:p2 ' quote" },
				{ HERDR_PANE_ID: "--source=foreign" }, { HERDR_PANE_ID: "w1:p2;echo" },
				{ HERDR_SOCKET_PATH: "relative.sock" }, { HERDR_SOCKET_PATH: log },
				{ HERDR_SOCKET_PATH: socket + "\n" }, { HERDR_BIN_PATH: "herdr" }, { HERDR_BIN_PATH: bin + "-missing" },
			]) assert.equal(projectHerdrEnvironment({ ...env, HERDR_PANE_ID: "w1:p2", ...change }), undefined);
			chmodSync(socket, 0o622);
			assert.equal(projectHerdrEnvironment({ ...env, HERDR_PANE_ID: "w1:p2" }), undefined);
			chmodSync(socket, 0o600);
			assert.equal(diagnostics.mock.callCount(), 11);
			diagnostics.mock.restore();
		}
		assert.deepEqual(projectHostEnvironment(env, Object.keys(env).filter((key) => key.startsWith("HERDR_"))), {
			PATH: env.PATH, HOME: home, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, DCHAT_IPC_DIR: ipc,
		});
		const fixture = new URL("./fixtures/project-host-herdr.ts", import.meta.url);
		// Node 22 marks node:sqlite experimental; keep exact application/privacy stderr assertions below.
		const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", fixture.pathname, receipt.launchId], { cwd, env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
		const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
		stop = async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await closed; };
		let errors = "", output = "", stopping = false, ready = false;
		child.on("message", (event: HerdrFixtureEvent) => observation.receive(event));
		child.once("error", (error: NodeJS.ErrnoException) => observation.fail(`Host subprocess error: ${error.code ?? "UNKNOWN"}`));
		child.once("exit", (code, signal) => { if (!stopping) observation.fail(`Host exited before TERM: ${code}/${signal}`); });
		child.stderr!.on("data", (v) => { errors += v; });
		child.stdout!.on("data", (v) => { output += v; if (!ready && output.includes("No live jobs.")) { ready = true; observation.receive({ fixture: "herdr", kind: "hostReady" }); } });
		const events = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
		await observation.wait("Host ready", (events) => events.some((e) => e.kind === "hostReady"));
		assert.equal(loadProjectReceipt(receipt.launchId, options).stage, "ready");
		if (mode !== "invalid") {
			await observation.wait("Observer ready", (events) => events.some((e) => e.kind === "observer" && e.phase === "ready"));
			await observation.report(1); // Real execFile callback completion, not merely observer setup or log appearance.
		}
		if (mode === "success") {
			child.send("working");
			await observation.wait("Working committed", (events) => events.some((e) => e.kind === "transition" && e.state === "working"));
			await observation.report(2);
			child.send("idle");
			await observation.wait("Idle committed", (events) => events.some((e) => e.kind === "transition" && e.state === "idle"));
			await observation.report(3);
		}
		const exited = once(child, "exit"); stopping = true; child.kill("SIGTERM"); assert.deepEqual(await exited, [0, null], errors);
		await closed; observation.assertComplete();
		assert.equal(loadProjectReceipt(receipt.launchId, options).stage, "ready", "optional reporter failure never becomes a launch failure");
		if (mode === "invalid") { assert.deepEqual(events(), []); assertHostStderr(errors, receipt.launchId, child.pid!, true); }
		else {
			assert.deepEqual(events().map((event) => event.args), expected);
			for (const event of events()) {
				// macOS may add this encoding hint on Node startup; it is not inherited reporting context.
				delete event.env.__CF_USER_TEXT_ENCODING;
				assert.deepEqual(event.env, safe, "only the explicit known reporting tuple and clean PATH reach the fake CLI");
			}
			assertHostStderr(errors, receipt.launchId, child.pid!);
		}
		passed = true;
	});
}
