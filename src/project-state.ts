import { projectJournalDirectory as projectRegistryDirectory } from "./project-journal-contract.ts";
import { chmodSync, copyFileSync, closeSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { localConfigPath, setConfigValue } from "./config.ts";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parse as parseYaml } from "yaml";
import { AgentDoc, createRegistry, InboxDoc, LiveDoc, ProviderDoc, UsageDoc, NestedCallDoc } from "@earendil-works/pi-durable";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";
import { JobTask, JobsIndex, JobLink, JobHandoffDoc } from "./tasks.ts";
import { PendingReminders, ReminderTask } from "./reminders.ts";
import { JobWorkspaceDoc } from "./workspaces.ts";
import { JobTags } from "./tags.ts";
import { RebootArchive } from "./reboot.ts";
import { acquireFileMutex, acquireStoreInspection, acquireStoreLease, ownsStoreLease, physicalStorePath, privateDirectory, privateFile, protectedAncestors } from "./project-launch-lock.ts";
import { canonical, digest, intentDigest, launchError, parseCreator, parseTarget, requestDigest, uuid, type LaunchIntent, type LaunchReceipt, type LaunchTarget, type TargetInspection, type LiveTargetEvidence, type SourceIdentity } from "./project-launch-protocol.ts";
import { ProjectBinding, writeProjectSeed, type PortableContext } from "./project-seed.ts";

export type ProjectStoreOptions = { registryDir?: string };
type StoredReceipt = LaunchReceipt & { stagingPath?: string; storeIdentity?: string };
export { projectRegistryDirectory };
const within = (root: string, path: string) => { const rel = relative(root, path); return rel === "" || (rel !== ".." && !rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(rel)); };
export const storeIdentity = (path: string): string => { const s = statSync(path); return `${s.dev}:${s.ino}:${s.birthtimeMs}`; };
export const mainIdForStore = (path: string): string => { const s = statSync(path); return `main:${digestText(`${realpathSync(path)}:${s.ino}:${s.birthtimeMs}`).slice(0, 32)}`; };
// Main rendezvous uses a raw text hash, not the canonical-object digest.
import { createHash } from "node:crypto";
const digestText = (text: string) => createHash("sha256").update(text).digest("hex");
const logicalIdentity = (target: LaunchTarget, cwd: string) => digest({ workspaceId: target.workspaceId, projectId: target.projectId, checkoutId: target.checkoutId, cwd });
/** Shared authoritative logical-ownership predicate; callers supply only already-read registry metadata. */
export function assertProjectTargetIdentity(identity: string | undefined, target: LaunchTarget, cwd: string): string {
	const actual = logicalIdentity(target, cwd);
	if (identity !== undefined && identity !== actual) launchError("projectLaunchConflict");
	return actual;
}
/** Existing project state may predate private defaults, but no other uid/group may write it. */
function ownedStateFile(path: string, matchingStagingFile?: string): void {
	const stat = lstatSync(path);
	const other = matchingStagingFile ? lstatSync(matchingStagingFile) : undefined;
	const publishedPair = stat.nlink === 2 && other?.isFile() && !other.isSymbolicLink() && other.dev === stat.dev && other.ino === stat.ino && (stat.mode & 0o077) === 0;
	if (!stat.isFile() || stat.isSymbolicLink() || (stat.nlink !== 1 && !publishedPair) || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o022) !== 0) launchError("projectLaunchStateUnsafe");
}
function stateDirectory(path: string): void {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	const stat = lstatSync(path);
	if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o022) !== 0 || (process.getuid && stat.uid !== process.getuid())) launchError("projectLaunchStateUnsafe");
}
/** Edit only this target's storage selection; never copy source settings/credentials. */
function selectLocalStore(cwd: string, storePath: string): void {
	stateDirectory(join(cwd, ".durable-chat"));
	const path = localConfigPath(cwd);
	const original = lstatSync(path, { throwIfNoEntry: false }) ? readFileSync(path) : undefined;
	const selected = original ? (parseYaml(original.toString()) as { store?: unknown } | null)?.store : undefined;
	if (selected !== undefined) {
		try { if (typeof selected !== "string" || physicalStorePath(resolve(cwd, selected)) !== storePath) return launchError("projectLaunchConflict"); }
		catch { return launchError("projectLaunchConflict"); }
		return;
	}
	const stage = mkdtempSync(join(cwd, ".durable-chat/.project-config-"));
	try {
		const staged = join(stage, "config.yaml");
		if (original) writeFileSync(staged, original, { mode: 0o600 });
		setConfigValue(staged, "store", relative(cwd, storePath));
		const current = lstatSync(path, { throwIfNoEntry: false }) ? readFileSync(path) : undefined;
		if (original ? !current?.equals(original) : current !== undefined) return launchError("projectLaunchConflict");
		renameSync(staged, path);
	} finally { rmSync(stage, { recursive: true, force: true }); }
}
/** Ordinary upgraded dchat opens must not recreate a missing managed target either. */
export function assertManagedStoreAvailable(path: string, options: ProjectStoreOptions = {}): void {
	const root = options.registryDir ?? projectRegistryDirectory();
	if (!lstatSync(join(root, "registry.sqlite"), { throwIfNoEntry: false })) return;
	const db = openRegistry(options);
	try {
		const key = digest({ storePath: physicalStorePath(path) });
		if (db.prepare("SELECT physicalKey FROM targets WHERE physicalKey=?").get(key) && !lstatSync(path, { throwIfNoEntry: false })) {
			const lease = acquireFileMutex(join(root, key, "initialization.sqlite")); lease();
			launchError("projectLaunchStateMissing");
		}
	} finally { db.close(); }
}

function openRegistry(options: ProjectStoreOptions): DatabaseSync {
	const directory = options.registryDir ?? projectRegistryDirectory();
	privateDirectory(directory);
	const path = join(directory, "registry.sqlite");
	try { closeSync(openSync(path, "wx", 0o600)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
	privateFile(path);
	const db = new DatabaseSync(path);
	try {
		db.exec("PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS targets (physicalKey TEXT PRIMARY KEY, identity TEXT NOT NULL, initialized INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS receipts (launchId TEXT PRIMARY KEY, requestKey TEXT NOT NULL UNIQUE, requestHash TEXT NOT NULL, data TEXT NOT NULL)");
		return db;
	} catch (error) { db.close(); throw error; }
}
function requestKey(intent: LaunchIntent): string { return digest({ workspaceId: intent.target.workspaceId, creator: intent.creator, requestId: intent.requestId }); }
function parseReceipt(value: string): StoredReceipt {
	try {
		const v = JSON.parse(value) as StoredReceipt;
		if (v.version !== 1 || !["preparing", "prepared", "ready"].includes(v.stage) || !["reused", "forked"].includes(v.stateMode) || !/^[0-9a-f]{64}$/.test(v.intentHash) || !/^[0-9a-f]{64}$/.test(v.requestHash) || !/^[0-9a-f]{64}$/.test(v.physicalKey) || !isAbsolute(v.cwd) || !isAbsolute(v.storePath) || !within(v.cwd, v.storePath)) return launchError("projectLaunchStateUnsafe");
		uuid(v.launchId); uuid(v.requestId); parseTarget(v.target); parseCreator(v.creator);
		return v;
	} catch { return launchError("projectLaunchStateUnsafe"); }
}
function stagingFile(receipt: StoredReceipt): string | undefined {
	const path = receipt.stagingPath;
	if (path === undefined) return;
	if (typeof path !== "string" || basename(path) !== "store.sqlite" || dirname(dirname(path)) !== dirname(receipt.storePath) || !basename(dirname(path)).startsWith(".project-seed-")) return launchError("projectLaunchStateUnsafe");
	if (!lstatSync(dirname(path), { throwIfNoEntry: false })) return;
	privateDirectory(dirname(path));
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (!stat) return;
	if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) return launchError("projectLaunchStateUnsafe");
	return path;
}
function findReceipt(db: DatabaseSync, intent: LaunchIntent): StoredReceipt | undefined {
	const rows = db.prepare("SELECT data FROM receipts WHERE launchId=? OR requestKey=?").all(intent.launchId, requestKey(intent)) as Array<{ data: string }>;
	if (rows.length === 0) return undefined;
	if (rows.length !== 1) return launchError("projectLaunchConflict");
	const receipt = parseReceipt(rows[0]!.data);
	if (receipt.requestHash !== requestDigest(intent) || receipt.requestId !== intent.requestId || canonical(receipt.creator) !== canonical(intent.creator) || receipt.target.workspaceId !== intent.target.workspaceId) return launchError("projectLaunchConflict");
	return receipt;
}
function saveReceipt(db: DatabaseSync, receipt: StoredReceipt, key: string): void {
	db.prepare("INSERT INTO receipts (launchId,requestKey,requestHash,data) VALUES (?,?,?,?) ON CONFLICT(launchId) DO UPDATE SET data=excluded.data").run(receipt.launchId, key, receipt.requestHash, JSON.stringify(receipt));
}
function publicReceipt(receipt: StoredReceipt): LaunchReceipt { const { stagingPath: _stage, storeIdentity: _identity, ...result } = receipt; return result; }

function documentKindEncoder(db: DatabaseSync): (kind: string) => string {
	const schema = db.prepare("SELECT version FROM durable_schema WHERE singleton=1").get() as { version?: number } | undefined;
	// Pi 1.9 migrates indexed document kinds from JSON literals (v2) to plain strings (v3).
	// Inspect either representation without migrating the database or weakening the binding check.
	if (schema?.version === 2) return (kind) => JSON.stringify(kind);
	if (schema?.version === CURRENT_SQLITE_SCHEMA_VERSION) return (kind) => kind;
	return launchError("projectLaunchStateIncompatible");
}

/** Same immutable binding/seed policy for a snapshot validator or an exclusively owned SQLite handle. */
export function validateProjectDatabaseBinding(db: DatabaseSync, target: LaunchTarget, expectedSeed?: { launchId: string; intentHash: string }): boolean {
	try {
		const bound = db.prepare("SELECT r.kind,r.version,r.content FROM documents d JOIN document_revisions r ON r.document_id=d.id WHERE d.kind=? AND d.scope_kind='session' AND d.retired_at IS NULL ORDER BY r.seq DESC LIMIT 1").get(documentKindEncoder(db)("durable-chat.project-binding")) as { kind: string; version: number; content: string } | undefined;
		if (bound) {
			if (bound.kind !== "base" || bound.version !== 1) return launchError("projectLaunchStateIncompatible");
			const value = JSON.parse(bound.content) as { target?: LaunchTarget; launchId?: string; intentHash?: string };
			const previous = value.target;
			if (!previous || logicalIdentity(previous, realpathSync(previous.cwd)) !== logicalIdentity(target, realpathSync(target.cwd))) return launchError("projectLaunchConflict");
			if (expectedSeed && (value.launchId !== expectedSeed.launchId || value.intentHash !== expectedSeed.intentHash)) return launchError("projectLaunchConflict");
		} else if (expectedSeed) return launchError("projectLaunchConflict");
		return bound !== undefined;
	} catch (error) {
		if (error instanceof Error && "code" in error && String(error.code).startsWith("projectLaunch")) throw error;
		return launchError("projectLaunchStateIncompatible");
	}
}

/** Read only: never open a Harness, migrate another owner's DB, resolve auth, or run tasks. */
export function validateProjectDatabase(path: string, target: LaunchTarget, expectedSeed?: { launchId: string; intentHash: string }, matchingStagingFile?: string): void {
	ownedStateFile(path, matchingStagingFile);
	const release = acquireStoreInspection(path);
	let directory: string | undefined;
	let db: DatabaseSync | undefined;
	try {
		const owned = ownsStoreLease(path);
		// Unmanaged WAL/legacy owners cannot supply a coherent multi-file cut. Never ignore committed WAL.
		const names = [path, `${path}-wal`, `${path}-shm`, `${path}-journal`, `${path}.lock`];
		const fingerprint = () => names.map((file) => {
			const stat = lstatSync(file, { throwIfNoEntry: false, bigint: true });
			return stat ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : undefined;
		});
		if (!owned && names.slice(1).some((file) => lstatSync(file, { throwIfNoEntry: false }))) return launchError("projectLaunchStateUnsafe");
		const before = fingerprint();
		const header = Buffer.alloc(20), fd = openSync(path, "r");
		try { readSync(fd, header); } finally { closeSync(fd); }
		if (header.subarray(0, 16).toString() !== "SQLite format 3\0") return launchError("projectLaunchStateIncompatible");
		if (!owned && (header[18] !== 2 || header[19] !== 2)) return launchError("projectLaunchStateUnsafe");
		if (lstatSync(`${path}-journal`, { throwIfNoEntry: false })) return launchError("projectLaunchStateUnsafe");
		directory = mkdtempSync(join(tmpdir(), "dchat-inspect-"));
		const snapshot = join(directory, "store.sqlite");
		copyFileSync(path, snapshot); chmodSync(snapshot, 0o600);
		if (lstatSync(`${path}-wal`, { throwIfNoEntry: false })) {
			ownedStateFile(`${path}-wal`);
			copyFileSync(`${path}-wal`, `${snapshot}-wal`); chmodSync(`${snapshot}-wal`, 0o600);
		}
		if (JSON.stringify(fingerprint()) !== JSON.stringify(before)) return launchError("projectLaunchBusy");
		// SQLite may create/rebuild WAL/SHM only inside this private snapshot, never beside the source.
		db = new DatabaseSync(snapshot, { readOnly: true });
		db.exec("BEGIN");
		const encodeKind = documentKindEncoder(db);
		const root = db.prepare("SELECT record FROM conversations WHERE id=1").get() as { record?: string } | undefined;
		if (!root?.record || JSON.parse(root.record).id !== 1) return launchError("projectLaunchStateIncompatible");
		const registry = createRegistry();
		const versions = new Map([...registry.snapshot().tasks(), JobTask, ReminderTask].map((task) => [task.definition.name, task.definition]));
		for (const row of db.prepare("SELECT record FROM tasks WHERE status != 'terminal'").all() as Array<{ record: string }>) {
			const task = JSON.parse(row.record) as { kind: string; version: number };
			const definition = versions.get(task.kind);
			if (!definition || definition.version < task.version || (definition.version > task.version && !definition.migrate)) return launchError("projectLaunchStateIncompatible");
		}
		for (const token of [AgentDoc, InboxDoc, LiveDoc, ProviderDoc, UsageDoc, NestedCallDoc, PendingReminders, JobsIndex, JobLink, JobHandoffDoc, JobWorkspaceDoc, JobTags, RebootArchive]) {
			const rows = db.prepare("SELECT r.version FROM documents d JOIN document_revisions r ON r.document_id=d.id WHERE d.kind=? AND d.retired_at IS NULL AND r.seq=(SELECT MAX(latest.seq) FROM document_revisions latest WHERE latest.document_id=d.id)").all(encodeKind(token.definition.kind)) as Array<{ version?: number }>;
			if (rows.some((row) => typeof row.version !== "number" || row.version > token.definition.version || (row.version < token.definition.version && !token.definition.migrate))) return launchError("projectLaunchStateIncompatible");
		}
		validateProjectDatabaseBinding(db, target, expectedSeed);
	} catch (error) {
		if (error instanceof Error && "code" in error && String(error.code).startsWith("projectLaunch")) throw error;
		return launchError("projectLaunchStateIncompatible");
	} finally {
		try { db?.close(); }
		finally {
			try { if (directory) rmSync(directory, { recursive: true, force: true }); }
			finally { release(); }
		}
	}
}

/** Filesystem-only selection, shared by disk inspection and the loaded owner. Never opens SQLite/registry. */
export function resolveProjectTarget(raw: LaunchTarget): TargetInspection {
	const target = parseTarget(raw);
	const cwd = realpathSync(target.cwd);
	protectedAncestors(cwd);
	if (!lstatSync(cwd).isDirectory() || (process.getuid && lstatSync(cwd).uid !== process.getuid())) return launchError("projectLaunchStateUnsafe");
	const localDir = join(cwd, ".durable-chat");
	const local = lstatSync(localDir, { throwIfNoEntry: false });
	if (local && (!local.isDirectory() || local.isSymbolicLink() || (local.mode & 0o022) !== 0 || (process.getuid && local.uid !== process.getuid()))) return launchError("projectLaunchStateUnsafe");
	const configs = [join(localDir, "config.yaml"), join(localDir, "config.yml")].filter((p) => lstatSync(p, { throwIfNoEntry: false }));
	if (configs.length > 1) return launchError("projectLaunchStateAmbiguous");
	let configured: string | undefined;
	if (configs[0]) {
		const info = lstatSync(configs[0]);
		if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || (info.mode & 0o022) !== 0 || (process.getuid && info.uid !== process.getuid())) return launchError("projectLaunchStateUnsafe");
		try {
			const config = parseYaml(readFileSync(configs[0], "utf8")) as Record<string, unknown> | null;
			if (config?.store !== undefined) {
				if (typeof config.store !== "string" || !config.store || config.store.includes("\0") || config.store.startsWith("~")) return launchError("projectLaunchStateAmbiguous");
				configured = resolve(cwd, config.store);
			}
		} catch { return launchError("projectLaunchStateAmbiguous"); }
	}
	const standard = join(localDir, "store.sqlite");
	let storePath = configured ?? standard;
	if (!within(cwd, storePath)) return launchError("projectLaunchStateAmbiguous");
	const existing = lstatSync(storePath, { throwIfNoEntry: false });
	if (existing) {
		ownedStateFile(storePath);
		storePath = realpathSync(storePath);
		protectedAncestors(dirname(storePath));
		if (!within(cwd, storePath)) return launchError("projectLaunchStateUnsafe");
	}
	if (configured && configured !== standard && lstatSync(standard, { throwIfNoEntry: false })) return launchError("projectLaunchStateAmbiguous");
	if (!existing && ["-wal", "-shm"].some((suffix) => lstatSync(`${storePath}${suffix}`, { throwIfNoEntry: false }))) return launchError("projectLaunchStateUnsafe");
	if (!existing && configured) return launchError("projectLaunchStateMissing");
	const physicalKey = digest({ storePath });
	return { version: 1, state: existing ? "existing" : "uninitialized", target, cwd, storePath, physicalKey, ...(existing ? { mainId: mainIdForStore(storePath) } : {}) };
}

export function inspectProjectTarget(raw: LaunchTarget, options: ProjectStoreOptions = {}): TargetInspection {
	const selected = resolveProjectTarget(raw);
	const { target, cwd, storePath, physicalKey } = selected;
	const existing = selected.state === "existing";
	const db = openRegistry(options);
	try {
		const known = db.prepare("SELECT identity,initialized FROM targets WHERE physicalKey=?").get(physicalKey) as { identity: string; initialized: number } | undefined;
		assertProjectTargetIdentity(known?.identity, target, cwd);
		if (known && !existing) {
			const lease = acquireFileMutex(join(options.registryDir ?? projectRegistryDirectory(), physicalKey, "initialization.sqlite"));
			lease();
			return launchError("projectLaunchStateMissing");
		}
	} finally { db.close(); }

	for (const suffix of ["-wal", "-shm"]) {
		const side = lstatSync(`${storePath}${suffix}`, { throwIfNoEntry: false });
		if (side && !existing) return launchError("projectLaunchStateUnsafe");
		if (side) ownedStateFile(`${storePath}${suffix}`);
	}
	if (existing) validateProjectDatabase(storePath, target);
	return { version: 1, state: existing ? "existing" : "uninitialized", target, cwd, storePath, physicalKey, ...(existing ? { mainId: mainIdForStore(storePath) } : {}) };
}

/** Returns only a committed, matching receipt; do this before obtaining another source checkpoint. */
export function replayProjectReceipt(intent: LaunchIntent, options: ProjectStoreOptions = {}): LaunchReceipt | undefined {
	const db = openRegistry(options);
	try { const receipt = findReceipt(db, intent); return receipt ? publicReceipt(receipt) : undefined; }
	finally { db.close(); }
}
export async function prepareProjectTarget(intent: LaunchIntent, context?: PortableContext, options: ProjectStoreOptions = {}): Promise<LaunchReceipt> {
	const replay = replayProjectReceipt(intent, options);
	const root = options.registryDir ?? projectRegistryDirectory();
	const initialKey = replay?.physicalKey ?? inspectProjectTarget(intent.target, options).physicalKey;
	const lockDir = join(root, initialKey); privateDirectory(lockDir);
	let release: () => void;
	try { release = acquireFileMutex(join(lockDir, "initialization.sqlite")); }
	catch (error) { if (replay && error instanceof Error && "code" in error && error.code === "projectLaunchBusy") return replay; throw error; }
	let db: DatabaseSync | undefined;
	let releaseStore: (() => void) | undefined;
	try {
		db = openRegistry(options);
		let receipt = findReceipt(db, intent);
		if (receipt) {
			if (receipt.stage === "preparing") {
				const staging = stagingFile(receipt);
				if (!lstatSync(receipt.storePath, { throwIfNoEntry: false })) {
					if (!staging || receipt.stateMode !== "forked") return launchError("projectLaunchInterrupted");
					releaseStore = acquireStoreLease(receipt.storePath);
					if (lstatSync(`${receipt.storePath}.lock`, { throwIfNoEntry: false })) return launchError("projectLaunchBusy");
					validateProjectDatabase(staging, receipt.target, receipt);
					const staged = new DatabaseSync(staging);
					try { staged.exec("PRAGMA busy_timeout=0"); if ((staged.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number }).busy !== 0) return launchError("projectLaunchBusy"); }
					finally { staged.close(); }
					for (const suffix of ["", "-wal", "-shm"]) if (lstatSync(`${receipt.storePath}${suffix}`, { throwIfNoEntry: false })) return launchError("projectLaunchConflict");
					linkSync(staging, receipt.storePath);
				}
				validateProjectDatabase(receipt.storePath, receipt.target, receipt.stateMode === "forked" ? receipt : undefined, staging);
				if (staging) {
					if (storeIdentity(staging) !== storeIdentity(receipt.storePath)) return launchError("projectLaunchConflict");
					rmSync(dirname(staging), { recursive: true });
				}
				receipt = { ...receipt, stage: "prepared", mainId: mainIdForStore(receipt.storePath), storeIdentity: storeIdentity(receipt.storePath) };
				delete receipt.stagingPath;
				db.prepare("UPDATE targets SET initialized=1 WHERE physicalKey=?").run(receipt.physicalKey);
				saveReceipt(db, receipt, requestKey(intent));
			}
			inspectProjectTarget(intent.target, options);
			selectLocalStore(receipt.cwd, receipt.storePath);
			return publicReceipt(receipt);
		}
		let current = inspectProjectTarget(intent.target, options);
		if (current.state === "uninitialized" && !context) return launchError("projectLaunchSourceRequired");
		if (current.state === "uninitialized") {
			stateDirectory(dirname(current.storePath));
			releaseStore = acquireStoreLease(current.storePath);
			if (lstatSync(`${current.storePath}.lock`, { throwIfNoEntry: false })) return launchError("projectLaunchBusy");
			current = inspectProjectTarget(intent.target, options);
			if (current.physicalKey !== initialKey) return launchError("projectLaunchConflict");
		}
		const identity = logicalIdentity(intent.target, current.cwd);
		db.prepare("INSERT INTO targets (physicalKey,identity,initialized) VALUES (?,?,0) ON CONFLICT(physicalKey) DO NOTHING").run(current.physicalKey, identity);
		const binding = db.prepare("SELECT identity FROM targets WHERE physicalKey=?").get(current.physicalKey) as { identity: string };
		if (binding.identity !== identity) return launchError("projectLaunchConflict");
		receipt = {
			version: 1, launchId: intent.launchId, requestId: intent.requestId, intentHash: intentDigest(intent, context?.checkpoint), requestHash: requestDigest(intent),
			creator: intent.creator, target: intent.target, cwd: current.cwd, storePath: current.storePath, physicalKey: current.physicalKey,
			stateMode: current.state === "existing" ? "reused" : "forked", stage: current.state === "existing" ? "prepared" : "preparing",
			...(context ? { checkpoint: context.checkpoint } : {}),
		};
		saveReceipt(db, receipt, requestKey(intent));
		// Reserve the local selection before publication: ordinary opens must not fall through to global state.
		selectLocalStore(current.cwd, current.storePath);
		if (current.state === "uninitialized") {
			stateDirectory(dirname(current.storePath));
			const stage = mkdtempSync(join(dirname(current.storePath), ".project-seed-"));
			receipt.stagingPath = join(stage, "store.sqlite"); saveReceipt(db, receipt, requestKey(intent));
			try {
				await writeProjectSeed(receipt.stagingPath, context!, { target: intent.target, launchId: intent.launchId, intentHash: receipt.intentHash });
				// Exclusive publication never clobbers a DB or sidecar created by a different opener.
				for (const suffix of ["", "-wal", "-shm"]) if (lstatSync(`${current.storePath}${suffix}`, { throwIfNoEntry: false })) return launchError("projectLaunchConflict");
				linkSync(receipt.stagingPath, current.storePath);
			} finally { rmSync(stage, { recursive: true, force: true }); }
		}
		selectLocalStore(current.cwd, current.storePath);
		const verified = inspectProjectTarget(intent.target, options);
		if (verified.physicalKey !== current.physicalKey || verified.cwd !== current.cwd) return launchError("projectLaunchConflict");
		receipt.stage = "prepared"; delete receipt.stagingPath;
		receipt.storeIdentity = storeIdentity(receipt.storePath); receipt.mainId = mainIdForStore(receipt.storePath);
		db.prepare("UPDATE targets SET initialized=1 WHERE physicalKey=?").run(receipt.physicalKey);
		saveReceipt(db, receipt, requestKey(intent));
		return publicReceipt(receipt);
	} finally { db?.close(); releaseStore?.(); release(); }
}
export function loadProjectReceipt(id: string, options: ProjectStoreOptions = {}): LaunchReceipt {
	const db = openRegistry(options);
	try {
		const row = db.prepare("SELECT data FROM receipts WHERE launchId=?").get(uuid(id)) as { data: string } | undefined;
		if (!row) return launchError("projectLaunchStateMissing");
		return publicReceipt(parseReceipt(row.data));
	} finally { db.close(); }
}
export function verifyProjectHostReceipt(id: string, options: ProjectStoreOptions = {}): LaunchReceipt {
	const db = openRegistry(options);
	try {
		const row = db.prepare("SELECT data FROM receipts WHERE launchId=?").get(uuid(id)) as { data: string } | undefined;
		if (!row) return launchError("projectLaunchStateMissing");
		const receipt = parseReceipt(row.data);
		if (receipt.stage === "preparing") return launchError("projectLaunchInterrupted");
		const current = inspectProjectTarget(receipt.target, options);
		if (current.state !== "existing" || current.physicalKey !== receipt.physicalKey || current.cwd !== receipt.cwd || storeIdentity(current.storePath) !== receipt.storeIdentity) return launchError("projectLaunchConflict");
		if (receipt.stateMode === "forked") validateProjectDatabase(current.storePath, receipt.target, receipt);
		return publicReceipt(receipt);
	} finally { db.close(); }
}
export function markProjectHostReady(id: string, owner: { mainId: string; runtimeId: string }, options: ProjectStoreOptions = {}): LaunchReceipt {
	const receipt = verifyProjectHostReceipt(id, options);
	if (receipt.mainId !== owner.mainId) return launchError("projectLaunchConflict");
	const db = openRegistry(options);
	try {
		const row = db.prepare("SELECT data FROM receipts WHERE launchId=?").get(receipt.launchId) as { data: string };
		const updated = { ...parseReceipt(row.data), stage: "ready" as const, runtimeId: uuid(owner.runtimeId) };
		db.prepare("UPDATE receipts SET data=? WHERE launchId=?").run(JSON.stringify(updated), receipt.launchId);
		return publicReceipt(updated);
	} finally { db.close(); }
}

/** Capture immutable loaded binding once at owner setup; subsequent validation performs no SQL I/O. */
export async function loadedProjectBinding(runtime: Pick<import("./harness.ts").AppRuntime, "harness" | "context">): Promise<LaunchTarget | undefined> {
	return (await runtime.harness.snapshot(ProjectBinding, runtime.context))?.target;
}
export function validateOwnedProjectTarget(
	runtime: Pick<import("./harness.ts").AppRuntime, "storePath" | "cwd" | "projectLaunch" | "acpError">,
	loaded: SourceIdentity & { storeIdentity: string; binding?: LaunchTarget; registeredIdentity?: string },
	target: LaunchTarget,
): LiveTargetEvidence {
	if (runtime.acpError || canonical(runtime.projectLaunch.hint()) !== canonical({ mainId: loaded.mainId, runtimeId: loaded.runtimeId }) || !ownsStoreLease(runtime.storePath)) return launchError("projectLaunchInterrupted");
	const selected = resolveProjectTarget(target);
	if (selected.state !== "existing") return launchError("projectLaunchStateMissing");
	if (selected.cwd !== realpathSync(runtime.cwd) || selected.storePath !== physicalStorePath(runtime.storePath) || selected.mainId !== loaded.mainId || storeIdentity(selected.storePath) !== loaded.storeIdentity) return launchError("projectLaunchConflict");
	if (loaded.binding && logicalIdentity(loaded.binding, realpathSync(loaded.binding.cwd)) !== logicalIdentity(target, selected.cwd)) return launchError("projectLaunchConflict");
	if (loaded.registeredIdentity !== undefined && loaded.registeredIdentity !== logicalIdentity(target, selected.cwd)) return launchError("projectLaunchConflict");
	return { ...selected, version: 2, state: "live", storeIdentity: loaded.storeIdentity, mainId: loaded.mainId, runtimeId: loaded.runtimeId, observedAt: Date.now(), readiness: "ready" };
}

/** Existing adoption ownership is immutable owner-setup metadata, not rediscovered by the RPC. */
export function registeredProjectIdentity(path: string, options: ProjectStoreOptions = {}): string | undefined {
	const registry = join(options.registryDir ?? projectRegistryDirectory(), "registry.sqlite");
	if (!lstatSync(registry, { throwIfNoEntry: false })) return;
	privateFile(registry);
	const db = new DatabaseSync(registry, { readOnly: true });
	try { return (db.prepare("SELECT identity FROM targets WHERE physicalKey=?").get(digest({ storePath: physicalStorePath(path) })) as { identity?: string } | undefined)?.identity; }
	finally { db.close(); }
}
