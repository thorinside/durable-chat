import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { privateDirectory, privateFile, protectedAncestors } from "./project-launch-lock.ts";
import { projectRegistryDirectory, type ProjectStoreOptions } from "./project-state.ts";
import { canonical, digest, errorResult, HEX, isProjectLaunchCode, keys, launchError, object, parseCheckpoint, parseCreator, parseSource, parseStoreIdentity, parseTarget, uuid, type ProjectLaunchCode } from "./project-launch-protocol.ts";

export const JOURNAL_PROTOCOL = { version: 1, projectJournal: 1 } as const;
const STAGES = ["protocol", "inspect", "prepare", "host", "reconcile", "observe"] as const;
const OUTCOMES = ["started", "succeeded", "failed", "unknown"] as const;
const PATHS = ["cwd", "storePath", "acpEndpoint", "serverLocation", "serverSocket"] as const;
const JOURNAL_TABLE = "CREATE TABLE launch_journal (eventId TEXT PRIMARY KEY, launchId TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL)";
const HOSTS_TABLE = "CREATE TABLE launch_hosts (runtimeId TEXT PRIMARY KEY, launchId TEXT NOT NULL, observedAt INTEGER NOT NULL, data TEXT NOT NULL)";
export type JournalPaths = Partial<Record<typeof PATHS[number], string>>;
export type LaunchJournalEvent = {
	version: 1; eventId: string; launchId: string; requestId?: string; projectId?: string; checkoutId?: string; commandId?: string; inspectionRef?: string;
	stage: typeof STAGES[number]; outcome: typeof OUTCOMES[number]; at: number; errorCode?: ProjectLaunchCode; paths?: JournalPaths;
};
export type HostObservation = {
	version: 1; launchId: string; mainId: string; runtimeId: string; hostPid: number; observedAt: number;
	cwd: string; storePath: string; physicalKey: string; storeIdentity: string; acpEndpoint: string;
	paneId?: string; serverLocation?: string; serverSocket?: string;
};
export function metadataPath(value: unknown): string {
	if (typeof value !== "string" || value.length > 4096 || !isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) return launchError("projectLaunchInvalid");
	return value;
}
function time(value: unknown): number {
	if (!Number.isSafeInteger(value) || Number(value) < 1) return launchError("projectLaunchInvalid");
	return Number(value);
}
export function parseJournalEvent(value: unknown): LaunchJournalEvent {
	const v = object(value);
	keys(v, ["version", "eventId", "launchId", "requestId", "projectId", "checkoutId", "stage", "outcome", "at", "errorCode", "paths", "commandId", "inspectionRef"]);
	if (v.version !== 1 || !STAGES.includes(v.stage as never) || !OUTCOMES.includes(v.outcome as never) || (v.errorCode !== undefined && !isProjectLaunchCode(v.errorCode))) return launchError("projectLaunchInvalid");
	const paths: JournalPaths = {};
	if (v.paths !== undefined) {
		const p = object(v.paths); keys(p, PATHS);
		for (const name of PATHS) if (p[name] !== undefined) paths[name] = metadataPath(p[name]);
	}
	return { version: 1, eventId: uuid(v.eventId), launchId: uuid(v.launchId),
		...(v.requestId === undefined ? {} : { requestId: uuid(v.requestId) }),
		...(v.projectId === undefined ? {} : { projectId: uuid(v.projectId) }),
		...(v.checkoutId === undefined ? {} : { checkoutId: uuid(v.checkoutId) }),
		...(v.commandId === undefined ? {} : { commandId: uuid(v.commandId) }),
		...(v.inspectionRef === undefined ? {} : { inspectionRef: uuid(v.inspectionRef) }),
		stage: v.stage as LaunchJournalEvent["stage"], outcome: v.outcome as LaunchJournalEvent["outcome"], at: time(v.at),
		...(v.errorCode === undefined ? {} : { errorCode: v.errorCode as ProjectLaunchCode }),
		...(v.paths === undefined ? {} : { paths }) };
}
function parseHost(value: unknown): HostObservation {
	const v = object(value);
	keys(v, ["version", "launchId", "mainId", "runtimeId", "hostPid", "observedAt", "cwd", "storePath", "physicalKey", "storeIdentity", "acpEndpoint", "paneId", "serverLocation", "serverSocket"]);
	const source = parseSource({ mainId: v.mainId, runtimeId: v.runtimeId }), storeIdentity = parseStoreIdentity(v.storeIdentity);
	if (v.version !== 1 || !Number.isSafeInteger(v.hostPid) || Number(v.hostPid) < 1 || typeof v.physicalKey !== "string" || !/^[0-9a-f]{64}$/.test(v.physicalKey) || (v.paneId !== undefined && (typeof v.paneId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,255}$/.test(v.paneId)))) return launchError("projectLaunchInvalid");
	return { version: 1, launchId: uuid(v.launchId), ...source, hostPid: Number(v.hostPid), observedAt: time(v.observedAt),
		cwd: metadataPath(v.cwd), storePath: metadataPath(v.storePath), acpEndpoint: metadataPath(v.acpEndpoint), physicalKey: v.physicalKey, storeIdentity,
		...(v.paneId === undefined ? {} : { paneId: v.paneId as string }),
		...(v.serverLocation === undefined ? {} : { serverLocation: metadataPath(v.serverLocation) }),
		...(v.serverSocket === undefined ? {} : { serverSocket: metadataPath(v.serverSocket) }) };
}
/** Distinguish the writer's legitimate journal-only schema from missing/corrupt ownership metadata.
 * Read the caller's existing snapshot only; telemetry never supplies authoritative ownership facts.
 */
export function hasLaunchOwnershipMetadata(db: DatabaseSync): boolean {
	const ownership = db.prepare("SELECT type FROM sqlite_schema WHERE name IN ('targets','receipts')").all() as Array<{ type: string }>;
	if (ownership.length) {
		if (ownership.length !== 2 || ownership.some((row) => row.type !== "table")) return launchError("projectLaunchStateUnsafe");
		return true;
	}
	const schema = db.prepare("SELECT name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY name").all() as Array<{ name: string; sql: string }>;
	if (schema.length !== 2 || schema[0]!.name !== "launch_hosts" || schema[0]!.sql !== HOSTS_TABLE || schema[1]!.name !== "launch_journal" || schema[1]!.sql !== JOURNAL_TABLE) return launchError("projectLaunchStateUnsafe");
	try {
		for (const row of db.prepare("SELECT eventId,launchId,at,data FROM launch_journal").all() as Array<{ eventId: string; launchId: string; at: number; data: string }>) {
			const event = parseJournalEvent(JSON.parse(row.data));
			if (event.eventId !== row.eventId || event.launchId !== row.launchId || event.at !== row.at) return launchError("projectLaunchStateUnsafe");
		}
		for (const row of db.prepare("SELECT runtimeId,launchId,observedAt,data FROM launch_hosts").all() as Array<{ runtimeId: string; launchId: string; observedAt: number; data: string }>) {
			const host = parseHost(JSON.parse(row.data));
			if (host.runtimeId !== row.runtimeId || host.launchId !== row.launchId || host.observedAt !== row.observedAt) return launchError("projectLaunchStateUnsafe");
		}
	} catch { return launchError("projectLaunchStateUnsafe"); }
	return false;
}
/** The existing canonical registry only. Read mode never creates/migrates or opens conversation SQLite. */
function registry(options: ProjectStoreOptions, write: boolean): DatabaseSync | undefined {
	const root = options.registryDir ?? projectRegistryDirectory(), path = join(root, "registry.sqlite");
	if (write) {
		privateDirectory(root);
		try { closeSync(openSync(path, "wx", 0o600)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
	} else {
		const directory = lstatSync(root, { throwIfNoEntry: false });
		if (!directory) return;
		if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0) return launchError("projectLaunchStateUnsafe");
		if (!lstatSync(path, { throwIfNoEntry: false })) return;
	}
	protectedAncestors(root); privateFile(path);
	if (["-wal", "-shm", "-journal"].some((suffix) => lstatSync(path + suffix, { throwIfNoEntry: false }))) return launchError("projectLaunchStateUnsafe");
	const before = lstatSync(path);
	if (before.size > 0) {
		const header = Buffer.alloc(20), fd = openSync(path, "r");
		try { if (readSync(fd, header) !== 20 || header.subarray(0, 16).toString() !== "SQLite format 3\0" || header[18] !== 1 || header[19] !== 1) return launchError("projectLaunchStateUnsafe"); }
		finally { closeSync(fd); }
	}
	const db = new DatabaseSync(path, { readOnly: !write });
	try {
		const after = lstatSync(path);
		if (before.dev !== after.dev || before.ino !== after.ino) return launchError("projectLaunchStateUnsafe");
		db.exec("PRAGMA busy_timeout=0");
		if (write) db.exec([JOURNAL_TABLE, HOSTS_TABLE].map((statement) => statement.replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS ")).join("; "));
		return db;
	} catch (error) { db.close(); throw error; }
}
function append(table: "launch_journal" | "launch_hosts", idColumn: "eventId" | "runtimeId", atColumn: "at" | "observedAt", value: LaunchJournalEvent | HostObservation, options: ProjectStoreOptions): void {
	const db = registry(options, true)!;
	try {
		db.exec("BEGIN IMMEDIATE");
		const id = idColumn === "eventId" ? (value as LaunchJournalEvent).eventId : (value as HostObservation).runtimeId;
		const previous = db.prepare(`SELECT data FROM ${table} WHERE ${idColumn}=?`).get(id) as { data: string } | undefined;
		const data = canonical(value);
		if (previous) { if (previous.data !== data) return launchError("projectLaunchConflict"); }
		else db.prepare(`INSERT INTO ${table} (${idColumn},launchId,${atColumn},data) VALUES (?,?,?,?)`).run(id, value.launchId, atColumn === "at" ? (value as LaunchJournalEvent).at : (value as HostObservation).observedAt, data);
		db.exec("COMMIT");
	} finally { db.close(); }
}
export function recordLaunchJournal(raw: unknown, options: ProjectStoreOptions = {}): void {
	append("launch_journal", "eventId", "at", parseJournalEvent(raw), options);
}
/** Internal host producer seam; never accepted through project journal's external event schema. */
export function recordHostObservation(raw: HostObservation, options: ProjectStoreOptions = {}): void {
	append("launch_hosts", "runtimeId", "observedAt", parseHost(raw), options);
}
export function readLaunchMetadata(options: ProjectStoreOptions = {}): { receipts: unknown[]; events: LaunchJournalEvent[]; hosts: HostObservation[] } {
	const empty = { receipts: [], events: [], hosts: [] }, db = registry(options, false);
	if (!db) return empty;
	try {
		db.exec("BEGIN");
		const rows = (table: string) => {
			if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) return [];
			// Immutable rows are appended under BEGIN IMMEDIATE: rowid order is the authoritative append order.
			// Wall-clock timestamps may tie or move backwards and never define event/owner succession.
			return (db.prepare(`SELECT data FROM ${table} ORDER BY rowid ASC`).all() as Array<{ data: string }>).map((row) => JSON.parse(row.data) as unknown);
		};
		return { receipts: rows("receipts"), events: rows("launch_journal").map(parseJournalEvent), hosts: rows("launch_hosts").map(parseHost) };
	} finally { db.close(); }
}
/** Correlation only, never admission: read protected metadata without touching target state or private runtime configuration. */
export function readLaunchReceiptTrace(id: string, options: ProjectStoreOptions = {}): Pick<LaunchJournalEvent, "requestId" | "projectId" | "checkoutId"> {
	const launchId = uuid(id), db = registry(options, false);
	if (!db) return {};
	try {
		db.exec("BEGIN");
		if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='receipts'").get()) return {};
		const row = db.prepare("SELECT data FROM receipts WHERE launchId=?").get(launchId) as { data: string } | undefined;
		if (!row) return {};
		try {
			const r = object(JSON.parse(row.data));
			keys(r, ["version", "launchId", "requestId", "intentHash", "requestHash", "creator", "target", "cwd", "storePath", "physicalKey", "stateMode", "stage", "checkpoint", "mainId", "runtimeId", "stagingPath", "storeIdentity"]);
			if (r.version !== 1 || uuid(r.launchId) !== launchId || !["preparing", "prepared", "ready"].includes(String(r.stage)) || !["reused", "forked"].includes(String(r.stateMode)) || typeof r.intentHash !== "string" || !HEX.test(r.intentHash) || typeof r.requestHash !== "string" || !HEX.test(r.requestHash)) return {};
			const target = parseTarget(r.target), requestId = uuid(r.requestId), cwd = metadataPath(r.cwd), storePath = metadataPath(r.storePath);
			const suffix = relative(cwd, storePath);
			if (!suffix || suffix === ".." || suffix.startsWith("../") || isAbsolute(suffix) || r.physicalKey !== digest({ storePath })) return {};
			parseCreator(r.creator);
			if (Object.hasOwn(r, "checkpoint")) parseCheckpoint(r.checkpoint);
			if (Object.hasOwn(r, "stagingPath")) metadataPath(r.stagingPath);
			if (Object.hasOwn(r, "storeIdentity")) parseStoreIdentity(r.storeIdentity);
			if (Object.hasOwn(r, "runtimeId")) uuid(r.runtimeId);
			if (r.mainId !== undefined && (typeof r.mainId !== "string" || !/^main:[0-9a-f]{32}$/.test(r.mainId))) return {};
			return { requestId, projectId: target.projectId, checkoutId: target.checkoutId };
		} catch {
			// A malformed receipt cannot supply verified trace IDs. The normal host verifier still decides admission.
			return {};
		}
	} finally { db.close(); }
}
/** Actual local execution only: no invented row for failures before this process exists. */
export async function journalLaunchAttempt<T>(context: Omit<LaunchJournalEvent, "version" | "eventId" | "at" | "outcome" | "errorCode">, execute: () => Promise<T>, options: ProjectStoreOptions = {}): Promise<T> {
	const record = (outcome: LaunchJournalEvent["outcome"], errorCode?: ProjectLaunchCode) => recordLaunchJournal({ ...context, version: 1, eventId: randomUUID(), at: Date.now(), outcome, ...(errorCode ? { errorCode } : {}) }, options);
	record("started");
	let result: T;
	try { result = await execute(); }
	catch (error) {
		try { record("failed", errorResult(error).errorCode); } catch { /* Preserve original failure; producer still owns transport diagnostics. */ }
		throw error;
	}
	try { record("succeeded"); } catch { process.stderr.write("Launch journal outcome could not be recorded.\n"); }
	return result;
}
