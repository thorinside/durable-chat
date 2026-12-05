import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { JOURNAL_TABLE_SQL } from "../src/project-journal-schema.ts";
import { listProjectLaunches } from "../src/project-launch-list.ts";
import { recordHostObservation, recordLaunchJournal } from "../src/project-launch-journal.ts";
import { prepareProjectTarget, markProjectHostReady, storeIdentity } from "../src/project-state.ts";
import { openRuntime } from "../src/harness.ts";
import { ownerAddress } from "../src/acp.ts";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { LaunchIntent } from "../src/project-launch-protocol.ts";
import { writeFileSync } from "node:fs";

test("listing SDK-seeded actual owner is live, stale generation unavailable, then offline without reading target SQLite", { timeout: 15_000 }, async (t) => {
	const dir = realpathSync(mkdtempSync("/tmp/dll-")), cwd = join(dir, "project"), ipc = join(dir, "ipc");
	for (const p of [cwd, ipc]) mkdirSync(p, { mode: 0o700 });
	const options = { registryDir: join(dir, "registry"), ipcDirectory: ipc };
	const old = process.env.DCHAT_IPC_DIR; process.env.DCHAT_IPC_DIR = ipc;
	t.after(() => { if (old === undefined) delete process.env.DCHAT_IPC_DIR; else process.env.DCHAT_IPC_DIR = old; rmSync(dir, { recursive: true, force: true }); });
	assert.deepEqual(await listProjectLaunches(options), { version: 1, launches: [], hasMore: false });
	assert.deepEqual(readdirSync(dir).sort(), ["ipc", "project"]);
	const target = { workspaceId: randomUUID(), projectId: randomUUID(), checkoutId: randomUUID(), runnerId: randomUUID(), cwd, routeRevision: "one" };
	const intent: LaunchIntent = { version: 1, launchId: randomUUID(), requestId: randomUUID(), challenge: "a".repeat(64), issuedAt: Date.now(), expiresAt: Date.now() + 60_000, audience: "https://control.invalid/mcp", creator: { kind: "apiKey", id: "owner" }, selectors: { projectId: target.projectId }, target };
	const receipt = await prepareProjectTarget(intent, { checkpoint: { conversationId: 1, entryId: 1 }, hash: "a".repeat(64), messages: [{ message: fauxAssistantMessage("PRIVATE_TRANSCRIPT_NEVER_LIST"), projection: { version: 1, visibility: "assistant" } }] }, options);
	const config = join(cwd, ".durable-chat/config.yaml");
	writeFileSync(config, "provider: faux\ncodemode: false\nstore: .durable-chat/store.sqlite\nmcp:\n  enabled: false\n");
	let runtime = await openRuntime({ cwd, storePath: receipt.storePath, configPath: config, withMcp: false });
	try {
		const owner = runtime.projectLaunch.hint()!;
		markProjectHostReady(receipt.launchId, owner, options);
		recordHostObservation({ version: 1, launchId: receipt.launchId, ...owner, hostPid: process.pid, observedAt: Date.now(), cwd, storePath: receipt.storePath, physicalKey: receipt.physicalKey, storeIdentity: storeIdentity(receipt.storePath), acpEndpoint: ownerAddress(receipt.storePath), paneId: "w1:p2", serverLocation: dir, serverSocket: join(dir, "historical-herdr.sock") }, options);
		const db = new DatabaseSync(join(options.registryDir, "registry.sqlite"));
		try {
			const row = db.prepare("SELECT data FROM receipts WHERE launchId=?").get(receipt.launchId) as { data: string };
			db.prepare("UPDATE receipts SET data=? WHERE launchId=?").run(JSON.stringify({ ...JSON.parse(row.data), privateProof: "NEVER_LIST_PROOF", transcript: "NEVER_LIST_TRANSCRIPT" }), receipt.launchId);
		} finally { db.close(); }
		const before = readFileSync(join(options.registryDir, "registry.sqlite"));
		const list = await listProjectLaunches(options), row = list.launches[0]!;
		assert.equal(row.liveness.state, "live"); assert.equal(row.stage, "ready"); assert.equal(row.hostPid, process.pid); assert.equal(row.paneId, "w1:p2");
		assert.ok(row.liveness.observedAt >= Date.now() - 2000);
		assert.ok(!JSON.stringify(list).includes("NEVER_LIST")); assert.ok(!JSON.stringify(list).includes("intentHash")); assert.ok(!JSON.stringify(list).includes("checkpoint")); assert.ok(!JSON.stringify(list).includes("PRIVATE_TRANSCRIPT"));
		assert.deepEqual(readFileSync(join(options.registryDir, "registry.sqlite")), before);
		await runtime.close();
		runtime = await openRuntime({ cwd, storePath: receipt.storePath, configPath: config, withMcp: false });
		assert.notEqual(runtime.projectLaunch.hint()!.runtimeId, owner.runtimeId);
		assert.equal((await listProjectLaunches(options)).launches[0]!.liveness.state, "unavailable", "replacement generation is not the recorded owner");
		await runtime.close();
		const offline = (await listProjectLaunches(options)).launches[0]!;
		assert.equal(offline.stage, "ready"); assert.equal(offline.liveness.state, "unavailable");
		// A target that cannot possibly be opened as SQLite still permits an honest metadata read.
		writeFileSync(receipt.storePath, "not a database; listing must not open it");
		assert.equal((await listProjectLaunches(options)).launches[0]!.liveness.state, "unavailable");
	} finally { await runtime.close(); }
});

test("failed attempts without receipts list unknown fields; CLI list is non-creating, paged and strict", (t) => {
	const dir = realpathSync(mkdtempSync("/tmp/dll-cli-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
	const env = { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), NODE_NO_WARNINGS: "1" };
	const cli = new URL("../src/cli.ts", import.meta.url).pathname;
	const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { env, cwd: dir, encoding: "utf8", timeout: 10_000 });
	assert.deepEqual(JSON.parse(run(["launches", "list"]).stdout), { version: 1, launches: [], hasMore: false }); assert.deepEqual(readdirSync(dir), []);
	const options = { registryDir: join(dir, ".local/share/durable-chat/project-launch") };
	const event = { version: 1, eventId: randomUUID(), launchId: randomUUID(), requestId: randomUUID(), projectId: randomUUID(), checkoutId: randomUUID(), stage: "inspect", outcome: "failed", at: Date.now(), errorCode: "projectLaunchInterrupted", paths: { cwd: dir } };
	recordLaunchJournal(event, options);
	recordLaunchJournal({ ...event, launchId: randomUUID(), eventId: randomUUID(), requestId: undefined }, options);
	const registry = join(options.registryDir, "registry.sqlite"), before = readFileSync(registry);
	const result = run(["launches", "list", "--limit", "1"]);
	assert.equal(result.status, 0, result.stderr); const data = JSON.parse(result.stdout);
	assert.equal(data.hasMore, true); assert.equal(data.launches.length, 1); const row = data.launches[0];
	assert.equal(row.mainId, null); assert.equal(row.stateMode, null); assert.equal(row.stage, null); assert.equal(row.hostPid, null); assert.equal(row.paneId, null); assert.equal(row.liveness.state, "unknown");
	assert.equal(row.errorCode, "projectLaunchInterrupted"); assert.equal(row.attemptStage, "inspect");
	assert.deepEqual(readFileSync(registry), before);
	assert.equal(run(["launches", "list", "--limit", "0"]).status, 1);
	assert.equal(run(["launches", "list", "--store", "/never"]).status, 1);
	assert.equal(JSON.parse(run(["launches", "list", "--offset", "1"]).stdout).launches.length, 1);
});

test("actual receipt-host entry records own PID and bounded failed setup, without caller metadata becoming authority", { timeout: 15_000 }, async (t) => {
	const dir = realpathSync(mkdtempSync("/tmp/dll-host-")), home = join(dir, "home"), cwd = join(dir, "project"), ipc = join(dir, "ipc");
	for (const p of [home, cwd, ipc]) mkdirSync(p, { mode: 0o700 });
	let stop = async () => {}; t.after(async () => { await stop(); rmSync(dir, { recursive: true, force: true }); });
	const options = { registryDir: join(home, ".local/share/durable-chat/project-launch"), ipcDirectory: ipc };
	const target = { workspaceId: randomUUID(), projectId: randomUUID(), checkoutId: randomUUID(), runnerId: randomUUID(), cwd, routeRevision: "one" };
	const intent: LaunchIntent = { version: 1, launchId: randomUUID(), requestId: randomUUID(), challenge: "a".repeat(64), issuedAt: Date.now(), expiresAt: Date.now() + 60_000, audience: "https://control.invalid/mcp", creator: { kind: "apiKey", id: "owner" }, selectors: { projectId: target.projectId }, target };
	const receipt = await prepareProjectTarget(intent, { checkpoint: { conversationId: 1, entryId: 1 }, hash: "a".repeat(64), messages: [{ message: fauxAssistantMessage("complete"), projection: { version: 1, visibility: "assistant" } }] }, options);
	const config = join(cwd, ".durable-chat/config.yaml"); writeFileSync(config, "provider: faux\ncodemode: false\nstore: .durable-chat/store.sqlite\nmcp:\n  enabled: false\n");
	const cli = new URL("../src/cli.ts", import.meta.url).pathname;
	const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), DCHAT_IPC_DIR: ipc, NODE_NO_WARNINGS: "1" };
	const child = spawn(process.execPath, [cli, "project", "host", "--launch-id", receipt.launchId], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
	const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
	stop = async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await closed; };
	let errors = ""; child.stderr.on("data", (v) => { errors += v; });
	await Promise.race([once(child.stdout, "data"), once(child, "exit").then(() => { throw new Error(errors); })]);
	const live = await listProjectLaunches(options); assert.equal(live.launches[0]!.hostPid, child.pid); assert.equal(live.launches[0]!.liveness.state, "live");
	const exited = once(child, "exit"); child.kill("SIGTERM"); assert.deepEqual(await exited, [0, null], errors);
	assert.equal((await listProjectLaunches(options)).launches[0]!.liveness.state, "unavailable");
	writeFileSync(config, "provider: invalid-provider\n");
	const failed = spawnSync(process.execPath, [cli, "project", "host", "--launch-id", receipt.launchId], { env, cwd, encoding: "utf8", timeout: 10_000 });
	assert.equal(failed.status, 1);
	const row = (await listProjectLaunches(options)).launches[0]!; assert.equal(row.stage, "ready"); assert.equal(row.outcome, "failed"); assert.equal(row.errorCode, "projectLaunchInterrupted");
	assert.ok(!JSON.stringify(row).includes("invalid-provider"));
	const { readLaunchMetadata } = await import("../src/project-launch-journal.ts");
	const missing = receipt.storePath + ".fixture-retained"; renameSync(receipt.storePath, missing);
	try {
		const failure = spawnSync(process.execPath, [cli, "project", "host", "--launch-id", receipt.launchId], { env, cwd, encoding: "utf8", timeout: 10_000 });
		assert.equal(failure.status, 1); assert.equal(JSON.parse(failure.stdout).errorCode, "projectLaunchStateMissing");
		const events = readLaunchMetadata(options).events.slice(-2);
		assert.deepEqual(events.map((e) => e.outcome), ["started", "failed"]);
		for (const e of events) {
			assert.equal(e.requestId, receipt.requestId); assert.equal(e.projectId, target.projectId); assert.equal(e.checkoutId, target.checkoutId);
			assert.equal(e.paths, undefined, "trace lookup does not claim target inspection or copy private receipt data");
		}
		assert.equal(events[1]!.errorCode, "projectLaunchStateMissing");
		const db = new DatabaseSync(join(options.registryDir, "registry.sqlite"));
		try {
			const saved = db.prepare("SELECT data FROM receipts WHERE launchId=?").get(receipt.launchId) as { data: string };
			db.prepare("UPDATE receipts SET data=? WHERE launchId=?").run(JSON.stringify({ ...JSON.parse(saved.data), requestId: "INVALID_PRIVATE_RECEIPT" }), receipt.launchId);
		} finally { db.close(); }
		const invalid = spawnSync(process.execPath, [cli, "project", "host", "--launch-id", receipt.launchId], { env, cwd, encoding: "utf8", timeout: 10_000 });
		assert.equal(invalid.status, 1); assert.equal(JSON.parse(invalid.stdout).errorCode, "projectLaunchStateUnsafe");
		const unverified = readLaunchMetadata(options).events.slice(-2);
		assert.deepEqual(unverified.map((e) => e.outcome), ["started", "failed"]);
		for (const e of unverified) {
			assert.equal(e.requestId, undefined); assert.equal(e.projectId, undefined); assert.equal(e.checkoutId, undefined);
			assert.ok(!JSON.stringify(e).includes("INVALID_PRIVATE_RECEIPT"));
		}
	} finally { renameSync(missing, receipt.storePath); }
});

test("authoritative append order wins tied or backwards clocks without discarding history or changing paging", async (t) => {
	const dir = realpathSync(mkdtempSync("/tmp/dll-order-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
	const options = { registryDir: join(dir, "registry") }, launchId = randomUUID(), requestId = randomUUID();
	const fixed = 1_800_000_000_000;
	const clock = t.mock.method(Date, "now", () => fixed);
	const { journalLaunchAttempt, readLaunchMetadata } = await import("../src/project-launch-journal.ts");
	const { ProjectLaunchError } = await import("../src/project-launch-protocol.ts");
	await assert.rejects(journalLaunchAttempt({ launchId, requestId, stage: "inspect" }, async () => { throw new ProjectLaunchError("projectLaunchStateUnsafe"); }, options), ProjectLaunchError);
	const row = (await listProjectLaunches(options)).launches[0]!;
	assert.equal(row.outcome, "failed"); assert.equal(row.errorCode, "projectLaunchStateUnsafe"); assert.equal(row.at, fixed);
	const history = readLaunchMetadata(options).events;
	assert.deepEqual(history.map((e) => [e.outcome, e.at]), [["started", fixed], ["failed", fixed]]);
	clock.mock.restore();
	recordLaunchJournal({ version: 1, eventId: randomUUID(), launchId, stage: "host", outcome: "unknown", at: fixed - 1 }, options);
	assert.equal((await listProjectLaunches(options)).launches[0]!.outcome, "unknown", "clock rollback is not historical event order");
	assert.equal(readLaunchMetadata(options).events.length, 3);
	const other = randomUUID(); recordLaunchJournal({ version: 1, eventId: randomUUID(), launchId: other, stage: "inspect", outcome: "started", at: fixed }, options);
	const first = await listProjectLaunches({ ...options, limit: 1 }), second = await listProjectLaunches({ ...options, limit: 1, offset: 1 });
	assert.deepEqual([first.launches[0]!.launchId, second.launches[0]!.launchId], [launchId, other].sort());
	assert.equal(first.hasMore, true); assert.equal(second.hasMore, false);
});

test("absent legacy identity stays unknown but present malformed identities are visibly unsafe", async (t) => {
	const dir = realpathSync(mkdtempSync("/tmp/dll-identity-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
	const options = { registryDir: join(dir, "registry") }, launchId = randomUUID();
	const { digest, ProjectLaunchError } = await import("../src/project-launch-protocol.ts");
	recordLaunchJournal({ version: 1, eventId: randomUUID(), launchId, stage: "host", outcome: "started", at: Date.now() }, options);
	const storePath = join(dir, "never-open-conversation.sqlite"), registry = join(options.registryDir, "registry.sqlite");
	const receipt = { version: 1, launchId, requestId: randomUUID(), intentHash: "a".repeat(64), requestHash: "b".repeat(64), creator: { kind: "apiKey", id: "owner" },
		target: { workspaceId: randomUUID(), projectId: randomUUID(), checkoutId: randomUUID(), runnerId: randomUUID(), cwd: dir, routeRevision: "one" }, cwd: dir, storePath, physicalKey: digest({ storePath }), stateMode: "reused", stage: "prepared" };
	const db = new DatabaseSync(registry);
	try {
		db.exec(JOURNAL_TABLE_SQL.receipts + ";" + JOURNAL_TABLE_SQL.targets);
		db.prepare("INSERT INTO receipts VALUES (?,?,?,?)").run(launchId, "fixture-key", receipt.requestHash, JSON.stringify(receipt));
		assert.equal((await listProjectLaunches(options)).launches[0]!.liveness.state, "unknown");
		db.prepare("UPDATE receipts SET data=?").run(JSON.stringify({ ...receipt, storeIdentity: "1:2:3.4" }));
		assert.equal((await listProjectLaunches(options)).launches[0]!.liveness.state, "unknown");
		for (const storeIdentity of [false, "", { broken: true }, null, { version: 2, value: "1:2:3" }]) {
			db.prepare("UPDATE receipts SET data=?").run(JSON.stringify({ ...receipt, storeIdentity }));
			const before = readFileSync(registry);
			await assert.rejects(listProjectLaunches(options), (error: unknown) => error instanceof ProjectLaunchError && error.code === "projectLaunchStateUnsafe");
			assert.deepEqual(readFileSync(registry), before);
		}
		db.prepare("UPDATE receipts SET data=?").run(JSON.stringify({ ...receipt, version: 2 }));
		await assert.rejects(listProjectLaunches(options), (error: unknown) => error instanceof ProjectLaunchError && error.code === "projectLaunchStateUnsafe");
	} finally { db.close(); }
	assert.equal(readdirSync(dir).includes("never-open-conversation.sqlite"), false);
});
