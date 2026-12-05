// Fixed metadata-only reference implementation. Root consumers implement this contract in owned code;
// NEVER import/evaluate helper installation modules inside a credential-bearing runner process.
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { privateDirectory, privateFile, protectedAncestors } from "./project-launch-lock.ts";
import { canonical, errorResult, launchError, ProjectLaunchError, uuid, type ProjectLaunchCode } from "./project-launch-protocol.ts";
import { JOURNAL_SCHEMA_ID, parseJournalDescriptor, parseJournalEvent, projectJournalDirectory, type JournalDescriptor, type JournalStoreOptions, type LaunchJournalEvent } from "./project-journal-contract.ts";

export const JOURNAL_BUSY_TIMEOUT_MS = 50;
export const JOURNAL_TABLE_SQL = {
	launch_journal: "CREATE TABLE launch_journal (eventId TEXT PRIMARY KEY, launchId TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL)",
	launch_hosts: "CREATE TABLE launch_hosts (runtimeId TEXT PRIMARY KEY, launchId TEXT NOT NULL, observedAt INTEGER NOT NULL, data TEXT NOT NULL)",
	launch_journal_kind: "CREATE TABLE launch_journal_kind (singleton INTEGER PRIMARY KEY CHECK(singleton=1), schemaId TEXT NOT NULL, registryId TEXT NOT NULL)",
	receipts: "CREATE TABLE receipts (launchId TEXT PRIMARY KEY, requestKey TEXT NOT NULL UNIQUE, requestHash TEXT NOT NULL, data TEXT NOT NULL)",
	targets: "CREATE TABLE targets (physicalKey TEXT PRIMARY KEY, identity TEXT NOT NULL, initialized INTEGER NOT NULL DEFAULT 0)",
} as const;
const normalized = (value: string) => value.replace(/\s+/g, "").replace(/IFNOTEXISTS/gi, "").toUpperCase();
// BigInt/native nanoseconds avoid lossy inode or timestamp comparisons in a cached binding.
const identity = (s: BigIntStats) => `${s.dev}:${s.ino}:${s.birthtimeNs}`;
function privateStat(path: string): BigIntStats {
	privateFile(path);
	const s = lstatSync(path, { bigint: true }), uid = process.getuid?.();
	if (uid === undefined || s.uid !== BigInt(uid) || realpathSync(path) !== path) return launchError("projectLaunchStateUnsafe");
	return s;
}
function assertRoot(root: string): string {
	const s = lstatSync(root);
	if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid?.() || (s.mode & 0o077) !== 0) return launchError("projectLaunchStateUnsafe");
	protectedAncestors(root);
	return realpathSync(root);
}
function assertSidecars(path: string): void {
	if (["-wal", "-shm", "-journal"].some((suffix) => lstatSync(path + suffix, { throwIfNoEntry: false }))) return launchError("projectLaunchStateUnsafe");
}
/** No triggers/views/custom SQL objects: a journal insert cannot silently mutate other tables. */
export function assertJournalSchema(db: DatabaseSync, requireMarker: boolean): void {
	const rows = db.prepare("SELECT type,name,sql FROM sqlite_schema").all() as Array<{ type: string; name: string; sql: string | null }>;
	for (const row of rows) {
		if (row.type === "index" && row.sql === null && row.name.startsWith("sqlite_autoindex_")) continue;
		if (row.type !== "table" || !Object.hasOwn(JOURNAL_TABLE_SQL, row.name) || typeof row.sql !== "string" || normalized(row.sql) !== normalized(JOURNAL_TABLE_SQL[row.name as keyof typeof JOURNAL_TABLE_SQL])) return launchError("projectLaunchStateIncompatible");
	}
	const has = (name: string) => rows.some((r) => r.type === "table" && r.name === name);
	// Journal-only is legitimate; half an ownership/journal pair is not an absence fact.
	if (has("receipts") !== has("targets") || has("launch_journal") !== has("launch_hosts")) return launchError("projectLaunchStateIncompatible");
	if ((requireMarker || has("launch_journal_kind")) && ["launch_journal", "launch_hosts", "launch_journal_kind"].some((name) => !has(name))) return launchError("projectLaunchStateIncompatible");
}
function marker(db: DatabaseSync): { schemaId: string; registryId: string } {
	const rows = db.prepare("SELECT singleton,schemaId,registryId FROM launch_journal_kind").all() as Array<{ singleton: number; schemaId: string; registryId: string }>;
	if (rows.length !== 1 || rows[0]!.singleton !== 1 || rows[0]!.schemaId !== JOURNAL_SCHEMA_ID) return launchError("projectLaunchStateIncompatible");
	return { schemaId: JOURNAL_SCHEMA_ID, registryId: uuid(rows[0]!.registryId) };
}
/** Explicit metadata initialization only; never called by the descriptor-bound direct append path. */
export function initializeJournalSchema(db: DatabaseSync): void {
	db.exec("BEGIN IMMEDIATE");
	try {
		assertJournalSchema(db, false);
		const branded = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type=\'table\' AND name=\'launch_journal_kind\'").get();
		if (branded) marker(db); // A lost/corrupt marker is not an invitation to re-brand this database.
		for (const name of ["launch_journal", "launch_hosts", "launch_journal_kind"] as const) db.exec(JOURNAL_TABLE_SQL[name].replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS "));
		if (!branded) db.prepare("INSERT INTO launch_journal_kind (singleton,schemaId,registryId) VALUES (1,?,?)").run(JOURNAL_SCHEMA_ID, randomUUID());
		marker(db); db.exec("COMMIT");
	} catch (error) { db.exec("ROLLBACK"); throw error; }
}
function assertPinnedRegular(stat: BigIntStats, expectedIdentity: string): void {
	const uid = process.getuid?.();
	if (!stat.isFile() || stat.nlink !== 1n || uid === undefined || stat.uid !== BigInt(uid) || (stat.mode & 0o077n) !== 0n) return launchError("projectLaunchStateUnsafe");
	if (identity(stat) !== expectedIdentity) return launchError("projectLaunchConflict");
}
function pinPrivateRegular(path: string, expectedIdentity: string): number {
	// O_NOFOLLOW does not stop a replacement FIFO from blocking open itself. Do not read until fstat validates the FD.
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try { assertPinnedRegular(fstatSync(fd, { bigint: true }), expectedIdentity); return fd; }
	catch (error) { closeSync(fd); throw error; }
}
function openPinned(path: string, expectedIdentity: string): { db: DatabaseSync; check(): void; close(): void } {
	assertSidecars(path);
	const fd = pinPrivateRegular(path, expectedIdentity);
	let db: DatabaseSync | undefined;
	try {
		const check = () => {
			assertPinnedRegular(fstatSync(fd, { bigint: true }), expectedIdentity);
			const current = privateStat(path);
			if (identity(current) !== expectedIdentity) return launchError("projectLaunchConflict");
		};
		check();
		const header = Buffer.alloc(20);
		if (readSync(fd, header, 0, 20, 0) !== 20 || header.subarray(0, 16).toString() !== "SQLite format 3\0" || header[18] !== 1 || header[19] !== 1) return launchError("projectLaunchStateUnsafe");
		// SQLite URI mode=rw is essential: READWRITE|CREATE on a bare path is NOT existing-only.
		db = new DatabaseSync(pathToFileURL(path).href + "?mode=rw");
		db.exec(`PRAGMA busy_timeout=${JOURNAL_BUSY_TIMEOUT_MS}; PRAGMA synchronous=FULL`);
		check();
		const connection = db;
		return { db: connection, check, close() { try { connection.close(); } finally { closeSync(fd); } } };
	} catch (error) { try { db?.close(); } finally { closeSync(fd); } throw error; }
}
/** Run once during a successful availability negotiation; creates ONLY the canonical metadata registry/kind. */
export function describeLaunchJournal(options: JournalStoreOptions = {}): JournalDescriptor {
	const selected = options.registryDir ?? projectJournalDirectory();
	privateDirectory(selected);
	const root = assertRoot(selected), path = join(root, "registry.sqlite");
	try { closeSync(openSync(path, "wx", 0o600)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
	const before = privateStat(path);
	assertSidecars(path);
	// Brand-new empty files can only be initialized by this explicit public owner seam.
	if (before.size === 0n) {
		const fd = pinPrivateRegular(path, identity(before));
		try {
			const check = () => { assertPinnedRegular(fstatSync(fd, { bigint: true }), identity(before)); if (identity(privateStat(path)) !== identity(before)) return launchError("projectLaunchConflict"); };
			check();
			const db = new DatabaseSync(pathToFileURL(path).href + "?mode=rw");
			try { check(); db.exec(`PRAGMA busy_timeout=${JOURNAL_BUSY_TIMEOUT_MS}; PRAGMA synchronous=FULL`); initializeJournalSchema(db); check(); }
			finally { db.close(); }
		} finally { closeSync(fd); }
	}
	const bound = openPinned(path, identity(before));
	try {
		if (before.size > 0n) initializeJournalSchema(bound.db);
		bound.check();
		return { version: 1, schemaId: JOURNAL_SCHEMA_ID, registryPath: path, registryIdentity: identity(before), registryId: marker(bound.db).registryId };
	} finally { bound.close(); }
}
/** The ONLY append SQL in the v1 contract; no descriptor-supplied identifiers, queries, imports or commands. */
export function appendJournalEvent(db: DatabaseSync, event: LaunchJournalEvent): void {
	const data = canonical(event);
	const previous = db.prepare("SELECT data FROM launch_journal WHERE eventId=?").get(event.eventId) as { data: string } | undefined;
	if (previous) { if (previous.data !== data) return launchError("projectLaunchConflict"); }
	else db.prepare("INSERT INTO launch_journal (eventId,launchId,at,data) VALUES (?,?,?,?)").run(event.eventId, event.launchId, event.at, data);
}
export function appendExistingLaunchJournal(rawDescriptor: unknown, rawEvent: unknown, options: JournalStoreOptions = {}): void {
	const descriptor = parseJournalDescriptor(rawDescriptor), event = parseJournalEvent(rawEvent);
	const root = assertRoot(options.registryDir ?? projectJournalDirectory());
	if (descriptor.registryPath !== join(root, "registry.sqlite") || dirname(descriptor.registryPath) !== root) return launchError("projectLaunchStateUnsafe");
	const bound = openPinned(descriptor.registryPath, descriptor.registryIdentity);
	try {
		bound.db.exec("BEGIN IMMEDIATE");
		try {
			bound.check(); assertJournalSchema(bound.db, true);
			if (marker(bound.db).registryId !== descriptor.registryId) return launchError("projectLaunchConflict");
			appendJournalEvent(bound.db, event); bound.check(); bound.db.exec("COMMIT");
		} catch (error) { bound.db.exec("ROLLBACK"); throw error; }
	} finally { bound.close(); }
}
export type JournalAppendResult = { state: "recorded" } | { state: "notSupported" } | { state: "notRecorded"; errorCode: ProjectLaunchCode };
/** Optional terminal telemetry never throws over/masks a primary operation result. No retries or helper spawn. */
export function tryAppendExistingLaunchJournal(descriptor: unknown, event: unknown, options: JournalStoreOptions = {}): JournalAppendResult {
	if (descriptor == null) return { state: "notSupported" };
	try { appendExistingLaunchJournal(descriptor, event, options); return { state: "recorded" }; }
	catch (error) {
		if (error instanceof ProjectLaunchError && error.code === "projectLaunchUnsupported") return { state: "notSupported" };
		const code = (error as { errcode?: unknown })?.errcode;
		return { state: "notRecorded", errorCode: code === 5 || code === 6 ? "projectLaunchBusy" : errorResult(error).errorCode };
	}
}
