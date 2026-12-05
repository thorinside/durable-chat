import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openExistingRecoveryDatabase, recoverProjectStore } from "../src/project-recover.ts";
import { acquireFileMutex, acquireStoreLease } from "../src/project-launch-lock.ts";
import { digest, type LaunchTarget } from "../src/project-launch-protocol.ts";
import { inspectProjectTarget, storeIdentity, validateProjectDatabase } from "../src/project-state.ts";
import { readLaunchMetadata, readLaunchReceiptTrace, recordLaunchJournal } from "../src/project-launch-journal.ts";
import { describeLaunchJournal } from "../src/project-journal-append.ts";
import { JOURNAL_TABLE_SQL } from "../src/project-journal-schema.ts";
import { listProjectLaunches } from "../src/project-launch-list.ts";

function fixture(t: TestContext) {
	const dir = realpathSync(mkdtempSync("/tmp/dchat-recover-")), path = join(dir, "store.sqlite");
	const options = { registryDir: join(dir, "registry"), hostRoot: join(dir, "hosts") };
	mkdirSync(join(dir, ".durable-chat"), { mode: 0o700 });
	writeFileSync(join(dir, ".durable-chat/config.yaml"), "store: store.sqlite\n", { mode: 0o600 });
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const writer = new DatabaseSync(path);
	chmodSync(path, 0o600);
	writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE history(value TEXT); INSERT INTO history VALUES('main-row'); PRAGMA wal_checkpoint(TRUNCATE)");
	const reader = new DatabaseSync(path, { readOnly: true });
	reader.exec("BEGIN"); reader.prepare("SELECT * FROM history").all();
	writer.exec("INSERT INTO history VALUES('committed-wal-row')");
	return { dir, path, options, writer, reader, close() { writer.close(); reader.exec("ROLLBACK"); reader.close(); } };
}
function checksum(path: string) {
	const db = new DatabaseSync(path, { readOnly: true });
	try { return createHash("sha256").update(JSON.stringify(db.prepare("SELECT value FROM history ORDER BY value").all())).digest("hex"); }
	finally { db.close(); }
}
function stale(t: TestContext, path: string) {
	writeFileSync(path + ".lock", JSON.stringify({ pid: 123456789, at: 1 }), { mode: 0o600 });
	t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
		assert.equal(pid, 123456789); assert.equal(signal, 0);
		throw Object.assign(new Error("fixture stale PID"), { code: "ESRCH" });
	});
}
function coordinators(path: string, options: { registryDir: string; hostRoot: string }) {
	const key = digest({ storePath: path }), init = join(options.registryDir, key), host = join(options.hostRoot, key);
	mkdirSync(init, { recursive: true, mode: 0o700 }); mkdirSync(host, { recursive: true, mode: 0o700 });
	const release = acquireStoreLease(path); release();
	const paths = [join(init, "initialization.sqlite"), join(host, "host-lease.sqlite"),
		join("/tmp", `dchat-store-leases-${process.getuid!()}`, createHash("sha256").update(path).digest("hex") + ".sqlite")];
	for (const file of paths.slice(0, 2)) { const close = acquireFileMutex(file); close(); }
	return paths.map((file) => ({ file, ino: lstatSync(file).ino }));
}

test("explicit recovery preserves one main row plus committed WAL row; SQLite cleans sidecars, stale sentinel only, all permanent inodes retained", (t) => {
	const f = fixture(t); f.close();
	assert.ok(lstatSync(f.path + "-wal").size > 0);
	const expected = checksum(f.path), identity = storeIdentity(f.path), locks = coordinators(f.path, f.options);
	stale(t, f.path);
	const target: LaunchTarget = { workspaceId: randomUUID(), projectId: randomUUID(), checkoutId: randomUUID(), runnerId: randomUUID(), cwd: f.dir, routeRevision: "fixture" };
	assert.throws(() => validateProjectDatabase(f.path, target), /unsafe/);
	const result = recoverProjectStore({ storePath: f.path, expectedIdentity: identity }, f.options);
	assert.equal(result.outcome, "checkpointed"); assert.equal(result.stateValidation, "unknown");
	assert.equal(result.newExplicitRequestRequired, true); assert.deepEqual({ ...result.checkpoint }, { busy: 0, log: 0, checkpointed: 0 });
	assert.equal(storeIdentity(f.path), identity);
	for (const suffix of ["-wal", "-shm", ".lock"]) assert.equal(existsSync(f.path + suffix), false);
	for (const { file, ino } of locks) assert.equal(lstatSync(file).ino, ino);
	assert.equal(checksum(f.path), expected);
});

for (const kind of ["writer", "reader"] as const) test(`active ${kind} transaction blocks recovery without clearing PID metadata or WAL`, (t) => {
	const f = fixture(t);
	stale(t, f.path);
	if (kind === "writer") f.writer.exec("BEGIN IMMEDIATE");
	else f.writer.close();
	try {
		assert.throws(() => recoverProjectStore({ storePath: f.path }, f.options), /owner|progress/);
		assert.ok(existsSync(f.path + ".lock")); assert.ok(lstatSync(f.path + "-wal").size > 0);
	} finally {
		if (kind === "writer") { f.writer.exec("ROLLBACK"); f.writer.close(); }
		f.reader.exec("ROLLBACK"); f.reader.close();
	}
});

test("retained WAL exclusive connection rejects subsequent readers/writers after COMMIT until close", (t) => {
	const f = fixture(t); f.close();
	const lease = acquireStoreLease(f.path), recovery = openExistingRecoveryDatabase(f.path);
	try {
		recovery.prepare("SELECT name FROM sqlite_schema LIMIT 1").get();
		recovery.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT");
		for (const sql of ["SELECT * FROM history", "BEGIN IMMEDIATE"]) {
			const contender = openExistingRecoveryDatabase(f.path);
			try { assert.throws(() => sql.startsWith("SELECT") ? contender.prepare(sql).all() : contender.exec(sql), /locked/); }
			finally { contender.close(); }
		}
		assert.deepEqual({ ...recovery.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() }, { busy: 0, log: 0, checkpointed: 0 });
	} finally { recovery.close(); lease(); }
	assert.equal(existsSync(f.path + "-wal"), false); assert.equal(existsSync(f.path + "-shm"), false);
});

test("existing-only URI never creates a missing target, including disappearance after identity observation", (t) => {
	const f = fixture(t); f.close(); const identity = storeIdentity(f.path);
	renameSync(f.path, f.path + ".retained");
	assert.throws(() => openExistingRecoveryDatabase(f.path), /open database/);
	assert.equal(existsSync(f.path), false);
	assert.throws(() => recoverProjectStore({ storePath: f.path, expectedIdentity: identity }, f.options), /missing/);
	assert.equal(existsSync(f.path), false);
	assert.equal(existsSync(f.options.registryDir), false);
});

test("replacement identity, hardlink, canonical alias, symlink and live native lease block", (t) => {
	const f = fixture(t); f.close(); const identity = storeIdentity(f.path);
	renameSync(f.path, f.path + ".original");
	const replacement = new DatabaseSync(f.path); replacement.exec("CREATE TABLE other(v)"); replacement.close(); chmodSync(f.path, 0o600);
	const before = readFileSync(f.path);
	assert.throws(() => recoverProjectStore({ storePath: f.path, expectedIdentity: identity }, f.options), /conflict/);
	assert.deepEqual(readFileSync(f.path), before);
	rmSync(f.path); renameSync(f.path + ".original", f.path);
	const alias = f.path + ".alias"; linkSync(f.path, alias);
	assert.throws(() => recoverProjectStore({ storePath: f.path }, f.options), /unsafe/); rmSync(alias);
	symlinkSync(f.path, alias); assert.throws(() => recoverProjectStore({ storePath: alias }, f.options), /unsafe/); rmSync(alias);
	assert.throws(() => recoverProjectStore({ storePath: f.dir + "/./store.sqlite" }, f.options), /unsafe/);
	const release = acquireStoreLease(f.path);
	try { assert.throws(() => recoverProjectStore({ storePath: f.path }, f.options), /owner|progress/); }
	finally { release(); }
});

test("malformed/live PID sentinels and uncertain host generations are never cleared", (t) => {
	const f = fixture(t); f.close();
	writeFileSync(f.path + ".lock", "{}", { mode: 0o600 });
	assert.throws(() => recoverProjectStore({ storePath: f.path }, f.options), /unsafe/);
	assert.equal(readFileSync(f.path + ".lock", "utf8"), "{}");
	writeFileSync(f.path + ".lock", JSON.stringify({ pid: process.pid, at: Date.now() }));
	assert.throws(() => recoverProjectStore({ storePath: f.path }, f.options), /owner|progress/);
	assert.ok(existsSync(f.path + ".lock"));
	rmSync(f.path + ".lock");
	const host = join(f.options.hostRoot, digest({ storePath: f.path }));
	writeFileSync(join(host, "owner.json"), '{"version":2,"kind":"leasedHostMarker"}', { mode: 0o600 });
	const before = lstatSync(join(host, "host-lease.sqlite")).ino;
	assert.throws(() => recoverProjectStore({ storePath: f.path }, f.options), /conflict/);
	assert.equal(lstatSync(join(host, "host-lease.sqlite")).ino, before);
	assert.ok(existsSync(join(host, "owner.json")));
});

test("known receipt/initialized records are immutable and mismatched known identity rejects", (t) => {
	const f = fixture(t); f.close(); mkdirSync(f.options.registryDir, { mode: 0o700 });
	const path = join(f.options.registryDir, "registry.sqlite"), db = new DatabaseSync(path); chmodSync(path, 0o600);
	const target = { workspaceId: randomUUID(), projectId: randomUUID(), checkoutId: randomUUID(), runnerId: randomUUID(), cwd: f.dir, routeRevision: "fixture" };
	const receipt = { version: 1, target, launchId: randomUUID(), requestId: randomUUID(), physicalKey: digest({ storePath: f.path }),
		storePath: f.path, storeIdentity: storeIdentity(f.path), stage: "ready", stateMode: "reused" };
	db.exec(JOURNAL_TABLE_SQL.receipts + ";" + JOURNAL_TABLE_SQL.targets);
	db.prepare("INSERT INTO receipts VALUES(?,?,?,?)").run(receipt.launchId, randomUUID(), "b".repeat(64), JSON.stringify(receipt));
	db.prepare("INSERT INTO targets VALUES(?, ?, 1)").run(receipt.physicalKey, digest({ workspaceId: target.workspaceId, projectId: target.projectId, checkoutId: target.checkoutId, cwd: f.dir }));
	db.close();
	for (const outcome of ["failed", "unknown"]) recordLaunchJournal({ ...journalEvent(f.path), launchId: receipt.launchId, outcome }, f.options);
	const before = readFileSync(path);
	recoverProjectStore({ storePath: f.path }, f.options);
	assert.deepEqual(readFileSync(path), before);
	const mutate = new DatabaseSync(path);
	mutate.prepare("UPDATE receipts SET data=?").run(JSON.stringify({ ...receipt, storeIdentity: "0:0:0" })); mutate.close();
	assert.throws(() => recoverProjectStore({ storePath: f.path }, f.options), /conflict/);
});

test("empty/non-WAL files are never initialized or converted by recovery", (t) => {
	const f = fixture(t); f.close();
	const empty = join(f.dir, "empty.sqlite"); writeFileSync(empty, "", { mode: 0o600 });
	assert.throws(() => recoverProjectStore({ storePath: empty }, f.options), /corrupt|newer/);
	assert.equal(lstatSync(empty).size, 0);
	assert.equal(existsSync(empty + "-wal"), false); assert.equal(existsSync(empty + "-shm"), false);
});

test("receipt selector pins existing identity, leaves historical ready immutable, and returns blocked when authoritative validation fails", (t) => {
	const f = fixture(t); f.close(); mkdirSync(f.options.registryDir, { mode: 0o700 });
	const launchId = randomUUID(), path = join(f.options.registryDir, "registry.sqlite"), db = new DatabaseSync(path); chmodSync(path, 0o600);
	const target = { workspaceId: randomUUID(), projectId: randomUUID(), checkoutId: randomUUID(), runnerId: randomUUID(), cwd: f.dir, routeRevision: "fixture" };
	const receipt = { version: 1, launchId, requestId: randomUUID(), target, physicalKey: digest({ storePath: f.path }), storePath: f.path,
		storeIdentity: storeIdentity(f.path), stage: "ready", stateMode: "reused", intentHash: "private-not-output", checkpoint: { conversationId: 1, entryId: 2 } };
	db.exec(JOURNAL_TABLE_SQL.targets + ";" + JOURNAL_TABLE_SQL.receipts); db.prepare("INSERT INTO receipts VALUES(?,?,?,?)").run(launchId, randomUUID(), "b".repeat(64), JSON.stringify(receipt)); db.close();
	const before = readFileSync(path), result = recoverProjectStore({ launchId }, f.options);
	assert.equal(result.outcome, "checkpointed"); assert.equal(result.stateValidation, "blocked"); assert.equal(result.validationErrorCode, "projectLaunchStateIncompatible");
	assert.equal(result.launchId, launchId); assert.equal(JSON.stringify(result).includes("private-not-output"), false);
	assert.deepEqual(readFileSync(path), before);
});


function journalEvent(path: string) {
	return { version: 1, eventId: randomUUID(), launchId: randomUUID(), requestId: randomUUID(), projectId: randomUUID(), stage: "inspect", outcome: "failed", at: Date.now(), errorCode: "projectLaunchInterrupted", paths: { storePath: path } };
}
function registrySchema(path: string) {
	const db = new DatabaseSync(path, { readOnly: true });
	try { return db.prepare("SELECT type,name,sql FROM sqlite_schema ORDER BY name").all(); }
	finally { db.close(); }
}

for (const kind of ["legacy", "marked"] as const) test(`${kind} journal-only metadata permits explicit recovery/listing without ownership tables or receipt inference`, async (t) => {
	const f = fixture(t); f.close(); const expected = checksum(f.path), identity = storeIdentity(f.path), event = journalEvent(f.path);
	recordLaunchJournal(event, f.options);
	if (kind === "legacy") {
		const db = new DatabaseSync(join(f.options.registryDir, "registry.sqlite"));
		db.exec("DROP TABLE launch_journal_kind"); db.close(); // Exact pre-marker writer format.
	}
	const registry = join(f.options.registryDir, "registry.sqlite"), before = readFileSync(registry), schema = registrySchema(registry);
	assert.throws(() => recoverProjectStore({ launchId: event.launchId }, f.options), { code: "projectLaunchStateMissing" });
	const result = recoverProjectStore({ storePath: f.path, expectedIdentity: identity }, f.options);
	assert.equal(result.outcome, "checkpointed"); assert.equal(result.stateValidation, "unknown"); assert.equal(result.launchId, undefined);
	assert.equal(checksum(f.path), expected); assert.equal(storeIdentity(f.path), identity);
	assert.deepEqual(schema.filter((row) => row.type === "table").map((row) => row.name), kind === "legacy" ? ["launch_hosts", "launch_journal"] : ["launch_hosts", "launch_journal", "launch_journal_kind"]);
	assert.deepEqual(readLaunchMetadata(f.options).events, [event]);
	assert.deepEqual(readLaunchReceiptTrace(event.launchId, f.options), {});
	const listed = await listProjectLaunches(f.options);
	assert.equal(listed.launches[0]!.outcome, "failed"); assert.equal(listed.launches[0]!.liveness.state, "unknown");
	assert.deepEqual(registrySchema(registry), schema); assert.deepEqual(readFileSync(registry), before);
});

test("actual CLI journal append then explicit recovery preserves data and journal-only table set", (t) => {
	const f = fixture(t); f.close(); const expected = checksum(f.path), event = journalEvent(f.path);
	const cli = new URL("../src/cli.ts", import.meta.url).pathname;
	const env = { PATH: process.env.PATH, HOME: f.dir, XDG_CONFIG_HOME: join(f.dir, "config"), NODE_NO_WARNINGS: "1" };
	const run = (args: string[], input?: unknown) => spawnSync(process.execPath, [cli, ...args], { cwd: f.dir, env, encoding: "utf8", input: input === undefined ? undefined : JSON.stringify(input), timeout: 10_000 });
	const journal = run(["project", "journal"], event); assert.equal(journal.status, 0, journal.stderr);
	const registry = join(f.dir, ".local/share/durable-chat/project-launch/registry.sqlite"), schema = registrySchema(registry), before = readFileSync(registry);
	const missing = run(["project", "recover", "--launch-id", event.launchId]);
	assert.equal(missing.status, 1, missing.stderr); assert.equal(JSON.parse(missing.stdout).errorCode, "projectLaunchStateMissing");
	assert.ok(lstatSync(f.path + "-wal").size > 0, "committed history still needs SQLite WAL recovery after journal append");
	const recovered = run(["project", "recover", "--store", f.path, "--expected-identity", storeIdentity(f.path)]);
	assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
	assert.equal(JSON.parse(recovered.stdout).outcome, "checkpointed"); assert.equal(JSON.parse(recovered.stdout).stateValidation, "unknown");
	assert.equal(checksum(f.path), expected); assert.deepEqual(registrySchema(registry), schema); assert.deepEqual(readFileSync(registry), before);
});

test("partial ownership, unknown or malformed journal schemas and corrupt rows never count as absent ownership", async (t) => {
	for (const corrupt of ["CREATE TABLE targets(physicalKey TEXT)", "CREATE TABLE receipts(data TEXT)", "DROP TABLE launch_hosts", "CREATE TABLE unknown_metadata(value TEXT)", "ALTER TABLE launch_journal ADD COLUMN unknown TEXT", "UPDATE launch_journal SET data='{}'", "UPDATE launch_journal SET launchId='mismatched-index'", "DROP TABLE launch_journal; DROP TABLE launch_hosts", "DELETE FROM launch_journal_kind", "UPDATE launch_journal_kind SET schemaId='durable-chat.launch-journal.append.v2'", "UPDATE launch_journal_kind SET registryId='not-a-uuid'", "ALTER TABLE launch_journal_kind ADD COLUMN unknown TEXT", "PRAGMA ignore_check_constraints=ON; UPDATE launch_journal_kind SET singleton=2"]) {
		const f = fixture(t); f.close(); recordLaunchJournal(journalEvent(f.path), f.options);
		const registry = join(f.options.registryDir, "registry.sqlite"), db = new DatabaseSync(registry); db.exec(corrupt); db.close();
		const before = readFileSync(registry), storeBefore = readFileSync(f.path);
		assert.throws(() => recoverProjectStore({ storePath: f.path }, f.options), { code: "projectLaunchStateUnsafe" }, corrupt);
		assert.throws(() => recoverProjectStore({ launchId: randomUUID() }, f.options), { code: "projectLaunchStateUnsafe" }, corrupt);
		assert.throws(() => readLaunchMetadata(f.options), { code: "projectLaunchStateUnsafe" }, corrupt);
		assert.throws(() => readLaunchReceiptTrace(randomUUID(), f.options), { code: "projectLaunchStateUnsafe" }, corrupt);
		await assert.rejects(listProjectLaunches(f.options), { code: "projectLaunchStateUnsafe" }, corrupt);
		assert.deepEqual(readFileSync(registry), before); assert.deepEqual(readFileSync(f.path), storeBefore);
	}
});

// Minimal compatible rows expose authoritative identity/seed policy without a Harness or provider.
function projectFixture(t: TestContext, alteredSeed?: { launchId?: string; intentHash?: string }) {
	const f = fixture(t), target: LaunchTarget = { workspaceId: randomUUID(), projectId: randomUUID(), checkoutId: randomUUID(), runnerId: randomUUID(), cwd: f.dir, routeRevision: "fixture" };
	const seed = { version: 1, launchId: randomUUID(), requestId: randomUUID(), creator: { kind: "apiKey", id: "fixture-owner" }, target,
		cwd: f.dir, storePath: f.path, physicalKey: digest({ storePath: f.path }), storeIdentity: storeIdentity(f.path),
		stage: "ready", stateMode: "forked", intentHash: "a".repeat(64), requestHash: "b".repeat(64) };
	f.writer.exec("CREATE TABLE durable_schema(singleton INTEGER PRIMARY KEY,version INTEGER); CREATE TABLE conversations(id INTEGER PRIMARY KEY,record TEXT); CREATE TABLE tasks(status TEXT,record TEXT); CREATE TABLE documents(id INTEGER PRIMARY KEY,kind TEXT,scope_kind TEXT,retired_at INTEGER); CREATE TABLE document_revisions(document_id INTEGER,seq INTEGER,kind TEXT,version INTEGER,content TEXT)");
	f.writer.prepare("INSERT INTO durable_schema VALUES(1,?)").run(CURRENT_SQLITE_SCHEMA_VERSION);
	f.writer.exec(`INSERT INTO conversations VALUES(1,'{"id":1}')`);
	f.writer.prepare("INSERT INTO documents VALUES(1,?,'session',NULL)").run(JSON.stringify("durable-chat.project-binding"));
	f.writer.prepare("INSERT INTO document_revisions VALUES(1,1,'base',1,?)").run(JSON.stringify({ target, launchId: seed.launchId, intentHash: seed.intentHash, ...alteredSeed }));
	f.close();
	const settled = new DatabaseSync(f.path); settled.prepare("SELECT name FROM sqlite_schema LIMIT 1").get(); settled.exec("PRAGMA wal_checkpoint(TRUNCATE)"); settled.close();
	mkdirSync(f.options.registryDir, { mode: 0o700 });
	const registry = join(f.options.registryDir, "registry.sqlite"), db = new DatabaseSync(registry); chmodSync(registry, 0o600);
	db.exec("CREATE TABLE targets(physicalKey TEXT PRIMARY KEY,identity TEXT NOT NULL,initialized INTEGER NOT NULL DEFAULT 0); CREATE TABLE receipts(launchId TEXT PRIMARY KEY,requestKey TEXT NOT NULL UNIQUE,requestHash TEXT NOT NULL,data TEXT NOT NULL)");
	db.prepare("INSERT INTO targets VALUES(?,?,1)").run(seed.physicalKey, digest({ workspaceId: target.workspaceId, projectId: target.projectId, checkoutId: target.checkoutId, cwd: f.dir }));
	db.prepare("INSERT INTO receipts VALUES(?,?,?,?)").run(seed.launchId, randomUUID(), seed.requestHash, JSON.stringify(seed)); db.close();
	return { ...f, target, seed, registry };
}

test("initialized registry logical conflict blocks recovery just as authoritative inspection, including explicit expected-identity selection", (t) => {
	const f = projectFixture(t); describeLaunchJournal(f.options);
	const registry = new DatabaseSync(f.registry);
	registry.prepare("UPDATE targets SET identity=? WHERE physicalKey=?").run("conflicting-logical-identity", f.seed.physicalKey); registry.close();
	const before = readFileSync(f.path), beforeRegistry = readFileSync(f.registry);
	assert.throws(() => inspectProjectTarget(f.target, f.options), { code: "projectLaunchConflict" });
	assert.throws(() => recoverProjectStore({ launchId: f.seed.launchId }, f.options), { code: "projectLaunchConflict" });
	assert.throws(() => recoverProjectStore({ storePath: f.path, expectedIdentity: f.seed.storeIdentity }, f.options), { code: "projectLaunchConflict" });
	assert.deepEqual(readFileSync(f.path), before); assert.deepEqual(readFileSync(f.registry), beforeRegistry);
});

for (const field of ["launchId", "intentHash"] as const) test(`original forked receipt ${field} mismatch cannot validate recovery when authoritative seed validation conflicts`, (t) => {
	const f = projectFixture(t, field === "launchId" ? { launchId: randomUUID() } : { intentHash: "f".repeat(64) });
	assert.throws(() => validateProjectDatabase(f.path, f.target, f.seed), { code: "projectLaunchConflict" });
	const beforeRegistry = readFileSync(f.registry), expected = checksum(f.path);
	const result = recoverProjectStore({ launchId: f.seed.launchId }, f.options);
	assert.equal(result.outcome, "checkpointed"); assert.equal(result.stateValidation, "blocked"); assert.equal(result.validationErrorCode, "projectLaunchConflict");
	assert.equal(checksum(f.path), expected); assert.deepEqual(readFileSync(f.registry), beforeRegistry);
});

test("reused receipt B validates against original external seed A, never B's different intent hash", (t) => {
	const f = projectFixture(t), reused = { ...f.seed, launchId: randomUUID(), requestId: randomUUID(), stateMode: "reused", intentHash: "c".repeat(64) };
	const registry = new DatabaseSync(f.registry); registry.prepare("INSERT INTO receipts VALUES(?,?,?,?)").run(reused.launchId, randomUUID(), reused.requestHash, JSON.stringify(reused)); registry.close();
	validateProjectDatabase(f.path, f.target, f.seed);
	const result = recoverProjectStore({ launchId: reused.launchId }, f.options);
	assert.equal(result.stateValidation, "validated"); assert.equal(result.validationErrorCode, undefined);
});

test("reused receipt with missing original external seed proof stays unknown, not self-attested from database binding", (t) => {
	const f = projectFixture(t), reused = { ...f.seed, stateMode: "reused", launchId: randomUUID(), intentHash: "c".repeat(64) };
	const registry = new DatabaseSync(f.registry); registry.prepare("UPDATE receipts SET launchId=?,data=?").run(reused.launchId, JSON.stringify(reused)); registry.close();
	const result = recoverProjectStore({ launchId: reused.launchId }, f.options);
	assert.equal(result.outcome, "checkpointed"); assert.equal(result.stateValidation, "unknown");
});

test("ownership tables cannot bypass a malformed journal-kind marker", (t) => {
	const f = projectFixture(t); describeLaunchJournal(f.options);
	const db = new DatabaseSync(f.registry); db.exec("DELETE FROM launch_journal_kind"); db.close();
	const before = readFileSync(f.registry), storeBefore = readFileSync(f.path);
	assert.throws(() => recoverProjectStore({ launchId: f.seed.launchId }, f.options), { code: "projectLaunchStateUnsafe" });
	assert.throws(() => recoverProjectStore({ storePath: f.path, expectedIdentity: f.seed.storeIdentity }, f.options), { code: "projectLaunchStateUnsafe" });
	assert.throws(() => readLaunchMetadata(f.options), { code: "projectLaunchStateUnsafe" });
	assert.deepEqual(readFileSync(f.registry), before); assert.deepEqual(readFileSync(f.path), storeBefore);
});
