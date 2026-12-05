import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, readdirSync, lstatSync, readFileSync, linkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { recordLaunchJournal, readLaunchMetadata, journalLaunchAttempt, JOURNAL_PROTOCOL } from "../src/project-launch-journal.ts";
import { ProjectLaunchError } from "../src/project-launch-protocol.ts";

test("canonical journal records failed actual attempts before any receipt, with immutable events and closed privacy", async (t) => {
	const dir = realpathSync(mkdtempSync("/tmp/dlj-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
	const options = { registryDir: join(dir, "registry") }, launchId = randomUUID(), requestId = randomUUID();
	assert.deepEqual(readLaunchMetadata(options), { receipts: [], events: [], hosts: [] }); assert.deepEqual(readdirSync(dir), []);
	for (const errorCode of ["projectLaunchInterrupted", "projectLaunchStateUnsafe"] as const) {
		await assert.rejects(journalLaunchAttempt({ launchId, requestId, stage: "inspect", paths: { cwd: dir } }, async () => {
			assert.equal(readLaunchMetadata(options).events.at(-1)?.outcome, "started");
			throw new ProjectLaunchError(errorCode);
		}, options), ProjectLaunchError);
	}
	const data = readLaunchMetadata(options);
	assert.equal(data.receipts.length, 0); assert.deepEqual(data.events.map((e) => e.outcome), ["started", "failed", "started", "failed"]);
	assert.equal(data.events[1]!.errorCode, "projectLaunchInterrupted");
	assert.equal(data.events[3]!.errorCode, "projectLaunchStateUnsafe");
	const event = { version: 1, eventId: randomUUID(), launchId, commandId: randomUUID(), inspectionRef: randomUUID(), stage: "protocol", outcome: "failed", at: Date.now(), errorCode: "projectLaunchUnsupported" };
	recordLaunchJournal(event, options); recordLaunchJournal(event, options);
	assert.throws(() => recordLaunchJournal({ ...event, outcome: "unknown" }, options), /conflicts/);
	for (const extra of [{ proof: "private" }, { intent: {} }, { source: {} }, { stdout: "private" }, { inspectionRef: "artifact:never" }, { diagnostic: { cause: "relayTimeout" } }, { paths: { auth: "/secret" } }]) assert.throws(() => recordLaunchJournal({ ...event, eventId: randomUUID(), ...extra }, options), /Invalid/);
	assert.ok(readLaunchMetadata(options).events.some((e) => e.requestId === undefined), "unknown requestId is never invented");
	assert.ok(!JSON.stringify(readLaunchMetadata(options)).includes('"proof"'));
	const registry = join(options.registryDir, "registry.sqlite");
	assert.equal(lstatSync(registry).mode & 0o077, 0);
	const before = readFileSync(registry); readLaunchMetadata(options); assert.deepEqual(readFileSync(registry), before);
	linkSync(registry, join(dir, "alias")); assert.throws(() => readLaunchMetadata(options), /unsafe/);
});

test("journal negotiation is separate from unchanged protocol2; actual CLI journal creates metadata only", (t) => {
	const dir = realpathSync(mkdtempSync("/tmp/dlj-cli-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
	const cli = new URL("../src/cli.ts", import.meta.url).pathname;
	const env = { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), NODE_NO_WARNINGS: "1" };
	const run = (args: string[], input?: unknown) => spawnSync(process.execPath, [cli, ...args], { env, cwd: dir, input: input === undefined ? undefined : JSON.stringify(input), encoding: "utf8", timeout: 10_000 });
	const protocol = run(["project", "protocol"]); assert.equal(protocol.status, 0, protocol.stderr);
	assert.deepEqual(JSON.parse(protocol.stdout), { version: 2, projectLaunch: 1, projectTargetValidation: 1, sourceProof: "ownerIntent", host: "receipt" });
	assert.deepEqual(JSON.parse(run(["project", "journal-protocol"]).stdout), JOURNAL_PROTOCOL);
	const event = { version: 1, eventId: randomUUID(), launchId: randomUUID(), requestId: randomUUID(), stage: "inspect", outcome: "failed", at: Date.now(), errorCode: "projectLaunchInterrupted" };
	const result = run(["project", "journal"], event); assert.equal(result.status, 0, result.stderr); assert.deepEqual(JSON.parse(result.stdout), { version: 1, recorded: true });
	const data = readLaunchMetadata({ registryDir: join(dir, ".local/share/durable-chat/project-launch") }); assert.deepEqual(data.events, [event]); assert.deepEqual(data.receipts, []);
	assert.equal(run(["project", "inspect"], { ...event, trace: {} }).status, 1, "legacy strict input is not expanded");
	assert.equal(run(["project", "journal"], { ...event, rawOutput: "never-store" }).status, 1);
	const projectId = randomUUID(), target = { workspaceId: randomUUID(), projectId, checkoutId: randomUUID(), runnerId: randomUUID(), cwd: dir, routeRevision: "one" };
	const intent = { version: 1, launchId: randomUUID(), requestId: randomUUID(), challenge: "a".repeat(64), issuedAt: Date.now(), expiresAt: Date.now() + 60_000, audience: "https://control.invalid/mcp", creator: { kind: "apiKey", id: "fixture" }, selectors: { projectId }, target };
	const failedPrepare = run(["project", "prepare"], { intent }); assert.equal(failedPrepare.status, 1);
	assert.equal(JSON.parse(failedPrepare.stdout).errorCode, "projectLaunchSourceRequired");
	const preparedEvents = readLaunchMetadata({ registryDir: join(dir, ".local/share/durable-chat/project-launch") }).events.filter((e) => e.launchId === intent.launchId);
	assert.deepEqual(preparedEvents.map((e) => e.outcome), ["started", "failed"]); assert.equal(preparedEvents[1]!.requestId, intent.requestId);
	assert.equal(lstatSync(join(dir, ".durable-chat"), { throwIfNoEntry: false }), undefined, "failed preparation never seeds target state");
});

test("read-only own-registry snapshot does not ignore WAL or mutate it", (t) => {
	const dir = realpathSync(mkdtempSync("/tmp/dlj-wal-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
	const options = { registryDir: join(dir, "registry") };
	recordLaunchJournal({ version: 1, eventId: randomUUID(), launchId: randomUUID(), stage: "prepare", outcome: "started", at: Date.now() }, options);
	const db = new DatabaseSync(join(options.registryDir, "registry.sqlite"));
	try { db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE probe(value); INSERT INTO probe VALUES(1)"); assert.throws(() => readLaunchMetadata(options), /unsafe/); } finally { db.close(); }
});

test("negotiated producer records actual nonzero/timeout helper failures without output or invented IDs", async (t) => {
	const dir = realpathSync(mkdtempSync("/tmp/dlj-helper-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
	const options = { registryDir: join(dir, "registry") };
	for (const timeout of [false, true]) {
		const launchId = randomUUID(), requestId = randomUUID();
		await assert.rejects(journalLaunchAttempt({ launchId, requestId, stage: "protocol" }, async () => {
			const child = spawnSync(process.execPath, ["-e", timeout ? "setInterval(()=>{},1000)" : "console.error('SECRET_HELPER_STDERR');process.exit(7)"], { encoding: "utf8", timeout: timeout ? 40 : 2000, env: { PATH: process.env.PATH } });
			if (timeout) assert.equal((child.error as NodeJS.ErrnoException)?.code, "ETIMEDOUT"); else assert.equal(child.status, 7);
			throw new ProjectLaunchError("projectLaunchInterrupted");
		}, options), ProjectLaunchError);
		const events = readLaunchMetadata(options).events.filter((e) => e.launchId === launchId);
		assert.deepEqual(events.map((e) => e.outcome), ["started", "failed"]); assert.equal(events[1]!.requestId, requestId);
	}
	assert.ok(!JSON.stringify(readLaunchMetadata(options)).includes("SECRET_HELPER_STDERR"));
});
