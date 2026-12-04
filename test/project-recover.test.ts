import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openExistingRecoveryDatabase, recoverProjectStore } from "../src/project-recover.ts";
import { acquireFileMutex, acquireStoreLease } from "../src/project-launch-lock.ts";
import { digest, type LaunchTarget } from "../src/project-launch-protocol.ts";
import { storeIdentity, validateProjectDatabase } from "../src/project-state.ts";

function fixture(t: TestContext) {
	const dir = realpathSync(mkdtempSync("/tmp/dchat-recover-")), path = join(dir, "store.sqlite");
	const options = { registryDir: join(dir, "registry"), hostRoot: join(dir, "hosts") };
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
	const receipt = { version: 1, launchId: randomUUID(), requestId: randomUUID(), physicalKey: digest({ storePath: f.path }),
		storePath: f.path, storeIdentity: storeIdentity(f.path), stage: "ready", stateMode: "reused" };
	db.exec("CREATE TABLE receipts(data TEXT); CREATE TABLE targets(physicalKey TEXT, identity TEXT, initialized INTEGER); CREATE TABLE attempt_history(status TEXT)");
	db.prepare("INSERT INTO receipts VALUES(?)").run(JSON.stringify(receipt));
	db.prepare("INSERT INTO targets VALUES(?, ?, 1)").run(receipt.physicalKey, "unchanged-known-identity");
	db.exec("INSERT INTO attempt_history VALUES('failed'),('unknown')"); db.close();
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
	db.exec("CREATE TABLE receipts(launchId TEXT, data TEXT)"); db.prepare("INSERT INTO receipts VALUES(?,?)").run(launchId, JSON.stringify(receipt)); db.close();
	const before = readFileSync(path), result = recoverProjectStore({ launchId }, f.options);
	assert.equal(result.outcome, "checkpointed"); assert.equal(result.stateValidation, "blocked"); assert.equal(result.validationErrorCode, "projectLaunchStateIncompatible");
	assert.equal(result.launchId, launchId); assert.equal(JSON.stringify(result).includes("private-not-output"), false);
	assert.deepEqual(readFileSync(path), before);
});
