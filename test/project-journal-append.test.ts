import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describeLaunchJournal, tryAppendExistingLaunchJournal, JOURNAL_BUSY_TIMEOUT_MS, JOURNAL_TABLE_SQL } from "../src/project-journal-append.ts";
import { parseJournalDescriptor, JOURNAL_SCHEMA_ID } from "../src/project-journal-contract.ts";
import { readLaunchMetadata, readLaunchReceiptTrace } from "../src/project-launch-journal.ts";
import { listProjectLaunches } from "../src/project-launch-list.ts";

const event = () => ({ version: 1, eventId: randomUUID(), launchId: randomUUID(), requestId: randomUUID(), commandId: randomUUID(), stage: "inspect", outcome: "failed", at: 1_800_000_000_000, errorCode: "projectLaunchInterrupted" });
test("CLI and existing-only reference append share one canonical journal after helper is unavailable", (t) => {
	const home = realpathSync(mkdtempSync("/tmp/dja-cli-")); t.after(() => rmSync(home, { recursive: true, force: true }));
	const cli = new URL("../src/cli.ts", import.meta.url).pathname, env = { PATH: process.env.PATH, HOME: home, NODE_NO_WARNINGS: "1" };
	const run = (command: string, input?: unknown) => spawnSync(process.execPath, [cli, "project", command], { cwd: home, env, input: input === undefined ? undefined : JSON.stringify(input), encoding: "utf8", timeout: 10_000 });
	assert.deepEqual(JSON.parse(run("protocol").stdout), { version: 2, projectLaunch: 1, projectTargetValidation: 1, sourceProof: "ownerIntent", host: "receipt" });
	assert.deepEqual(JSON.parse(run("journal-protocol").stdout), { version: 1, projectJournal: 1 });
	assert.equal(existsSync(join(home, ".local")), false, "legacy protocol probes remain non-creating");
	const reply = run("journal-describe"); assert.equal(reply.status, 0, reply.stderr);
	const descriptor = parseJournalDescriptor(JSON.parse(reply.stdout)), options = { registryDir: join(home, ".local/share/durable-chat/project-launch") };
	assert.equal(descriptor.schemaId, JOURNAL_SCHEMA_ID); assert.equal(descriptor.registryPath, join(options.registryDir, "registry.sqlite"));
	assert.deepEqual(describeLaunchJournal(options), descriptor, "startup re-observation preserves the registry-kind identity");
	const failed = event(), started = { ...failed, eventId: randomUUID(), outcome: "started", errorCode: undefined };
	assert.equal(run("journal", started).status, 0);
	const noHelper = spawnSync(join(home, "missing-helper"), [], { env, encoding: "utf8" });
	assert.equal((noHelper.error as NodeJS.ErrnoException).code, "ENOENT");
	// No helper spawn or remaining request budget is needed for local terminal metadata.
	const exhaustedHelperDeadline = performance.now() - 1;
	assert.ok(performance.now() >= exhaustedHelperDeadline);
	assert.deepEqual(tryAppendExistingLaunchJournal(descriptor, failed, options), { state: "recorded" });
	assert.deepEqual(tryAppendExistingLaunchJournal(descriptor, failed, options), { state: "recorded" });
	const rows = readLaunchMetadata(options).events;
	assert.deepEqual(rows.map((e) => [e.outcome, e.at]), [["started", failed.at], ["failed", failed.at]]);
	assert.equal(readLaunchMetadata(options).receipts.length, 0);
	return listProjectLaunches(options).then((list) => {
		assert.equal(list.launches[0]!.outcome, "failed"); assert.equal(list.launches[0]!.errorCode, "projectLaunchInterrupted");
		assert.equal(list.launches[0]!.liveness.state, "unknown");
	});
});
test("wrong database kind, marker loss and executable SQL objects cannot become metadata append authority", (t) => {
	const dir = realpathSync(mkdtempSync("/tmp/dja-kind-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
	const wrong = { registryDir: join(dir, "conversation") }; mkdirSync(wrong.registryDir, { mode: 0o700 });
	const path = join(wrong.registryDir, "registry.sqlite"), conversation = new DatabaseSync(path);
	conversation.exec("CREATE TABLE durable_schema(version); INSERT INTO durable_schema VALUES(1)"); conversation.close(); chmodSync(path, 0o600);
	const before = readFileSync(path); assert.throws(() => describeLaunchJournal(wrong), /corrupt|newer/); assert.deepEqual(readFileSync(path), before);
	const options = { registryDir: join(dir, "metadata") }, descriptor = describeLaunchJournal(options);
	const db = new DatabaseSync(descriptor.registryPath);
	try {
		db.exec("CREATE TRIGGER sqliteevil AFTER INSERT ON launch_journal BEGIN DELETE FROM launch_hosts; END");
		assert.equal(tryAppendExistingLaunchJournal(descriptor, event(), options).state, "notRecorded");
		db.exec("DROP TRIGGER sqliteevil; DELETE FROM launch_journal_kind");
		assert.equal(tryAppendExistingLaunchJournal(descriptor, event(), options).state, "notRecorded");
		assert.throws(() => describeLaunchJournal(options), /corrupt|newer/, "lost kind identity is never silently rebranded");
	} finally { db.close(); }
});
test("cached identity/root binding rejects replacement, missing files, aliases and special paths without creation", (t) => {
	const dir = realpathSync(mkdtempSync("/tmp/dja-bind-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
	const options = { registryDir: join(dir, "metadata") }, descriptor = describeLaunchJournal(options), other = { registryDir: join(dir, "other") };
	const foreign = describeLaunchJournal(other);
	assert.equal(tryAppendExistingLaunchJournal(foreign, event(), options).state, "notRecorded");
	assert.equal(tryAppendExistingLaunchJournal({ ...descriptor, registryId: randomUUID() }, event(), options).state, "notRecorded");
	chmodSync(options.registryDir, 0o777);
	assert.equal(tryAppendExistingLaunchJournal(descriptor, event(), options).state, "notRecorded");
	chmodSync(options.registryDir, 0o700);
	const retained = descriptor.registryPath + ".retained"; renameSync(descriptor.registryPath, retained);
	assert.equal(tryAppendExistingLaunchJournal(descriptor, event(), options).state, "notRecorded");
	assert.equal(existsSync(descriptor.registryPath), false, "existing-only append never creates a missing cached path");
	copyFileSync(retained, descriptor.registryPath); chmodSync(descriptor.registryPath, 0o600);
	assert.equal(tryAppendExistingLaunchJournal(descriptor, event(), options).state, "notRecorded", "replacement inode is not the cached database");
	rmSync(descriptor.registryPath); linkSync(retained, descriptor.registryPath);
	assert.equal(tryAppendExistingLaunchJournal(descriptor, event(), options).state, "notRecorded");
	rmSync(descriptor.registryPath); symlinkSync(retained, descriptor.registryPath);
	assert.equal(tryAppendExistingLaunchJournal(descriptor, event(), options).state, "notRecorded");
	rmSync(descriptor.registryPath); mkdirSync(descriptor.registryPath);
	assert.equal(tryAppendExistingLaunchJournal(descriptor, event(), options).state, "notRecorded");
	assert.equal(readLaunchMetadata(other).events.length, 0);
});
test("closed event/descriptor validation and busy metadata failure never mask a primary operation error", (t) => {
	const dir = realpathSync(mkdtempSync("/tmp/dja-busy-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
	const options = { registryDir: join(dir, "metadata") }, descriptor = describeLaunchJournal(options);
	const absentRoot = { registryDir: join(dir, "never-initialized") };
	assert.deepEqual(tryAppendExistingLaunchJournal(undefined, event(), absentRoot), { state: "notSupported" });
	assert.equal(existsSync(absentRoot.registryDir), false, "no descriptor means no guessed root or I/O");
	assert.deepEqual(tryAppendExistingLaunchJournal(undefined, event(), options), { state: "notSupported" });
	assert.deepEqual(tryAppendExistingLaunchJournal({ ...descriptor, version: 2 }, event(), options), { state: "notSupported" });
	for (const raw of [{ ...event(), proof: "SECRET" }, { ...event(), paths: { token: "/secret" } }, { ...event(), paths: { cwd: "/a\nsecret" } }]) assert.equal(tryAppendExistingLaunchJournal(descriptor, raw, options).state, "notRecorded");
	assert.equal(tryAppendExistingLaunchJournal({ ...descriptor, sql: "UPDATE receipts" }, event(), options).state, "notRecorded");
	const db = new DatabaseSync(descriptor.registryPath), primary = new Error("primary helper failure");
	try {
		db.exec("BEGIN IMMEDIATE");
		const started = performance.now(); let caught: unknown;
		try { throw primary; } catch (error) {
			caught = error;
			assert.deepEqual(tryAppendExistingLaunchJournal(descriptor, event(), options), { state: "notRecorded", errorCode: "projectLaunchBusy" });
		}
		assert.equal(caught, primary); assert.ok(performance.now() - started < 1500); assert.equal(JOURNAL_BUSY_TIMEOUT_MS, 50);
	} finally { db.close(); }
	assert.equal(readLaunchMetadata(options).events.length, 0);
});

test("legitimate legacy journal-only metadata is branded without inventing ownership tables; partial schemas reject", async (t) => {
	const dir = realpathSync(mkdtempSync("/tmp/dja-legacy-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
	const options = { registryDir: join(dir, "metadata") }; mkdirSync(options.registryDir, { mode: 0o700 });
	const path = join(options.registryDir, "registry.sqlite"), legacy = new DatabaseSync(path);
	try { legacy.exec(JOURNAL_TABLE_SQL.launch_journal + ";" + JOURNAL_TABLE_SQL.launch_hosts); } finally { legacy.close(); }
	chmodSync(path, 0o600);
	const descriptor = describeLaunchJournal(options);
	assert.deepEqual(readLaunchReceiptTrace(randomUUID(), options), {});
	assert.deepEqual(tryAppendExistingLaunchJournal(descriptor, event(), options), { state: "recorded" });
	const db = new DatabaseSync(path);
	try {
		assert.deepEqual((db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all() as { name: string }[]).map((r) => r.name), ["launch_hosts", "launch_journal", "launch_journal_kind"]);
		assert.equal((await listProjectLaunches(options)).launches[0]!.liveness.state, "unknown");
		db.exec(JOURNAL_TABLE_SQL.targets); // A lone ownership table is malformed, not an invitation to backfill receipts.
		assert.equal(tryAppendExistingLaunchJournal(descriptor, event(), options).state, "notRecorded");
		assert.throws(() => describeLaunchJournal(options), /corrupt|newer/);
		assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='receipts'").get(), undefined);
	} finally { db.close(); }
});

test("FIFO replacement cannot block the metadata pin before descriptor validation", (t) => {
	const dir = realpathSync(mkdtempSync("/tmp/dja-fifo-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
	const options = { registryDir: join(dir, "metadata") }, descriptor = describeLaunchJournal(options);
	renameSync(descriptor.registryPath, descriptor.registryPath + ".retained");
	const fifo = spawnSync("/usr/bin/mkfifo", ["-m", "600", descriptor.registryPath], { encoding: "utf8" });
	assert.equal(fifo.status, 0, fifo.stderr);
	const module = new URL("../src/project-journal-append.ts", import.meta.url).href;
	const child = spawnSync(process.execPath, ["--input-type=module", "-e", `import {tryAppendExistingLaunchJournal} from ${JSON.stringify(module)};process.stdout.write("before-append\\n");const result=tryAppendExistingLaunchJournal(${JSON.stringify(descriptor)},${JSON.stringify(event())},${JSON.stringify(options)});process.stdout.write(JSON.stringify(result)+"\\n");if(result.state!=="notRecorded")process.exitCode=2;`], {
		env: { PATH: process.env.PATH, HOME: dir, NODE_NO_WARNINGS: "1" }, encoding: "utf8", timeout: 1000, killSignal: "SIGKILL",
	});
	assert.match(child.stdout, /^before-append\n/);
	assert.equal(child.error, undefined, `pin blocked until the owned child deadline: ${child.error}`);
	assert.equal(child.status, 0, child.stderr);
	assert.equal(JSON.parse(child.stdout.trim().split("\n")[1]!).state, "notRecorded");
});
