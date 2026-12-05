import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { acquireFileMutex, acquireStoreLease, privateDirectory, privateFile, protectedAncestors } from "./project-launch-lock.ts";
import { assertProjectTargetIdentity, projectRegistryDirectory, resolveProjectTarget, storeIdentity, validateProjectDatabase, validateProjectDatabaseBinding } from "./project-state.ts";
import { canonical, digest, errorResult, launchError, parseTarget, uuid, type LaunchTarget } from "./project-launch-protocol.ts";
import { hasLaunchOwnershipMetadata } from "./project-launch-journal.ts";

export type RecoverySelector = { launchId: string } | { storePath: string; expectedIdentity?: string };
type RecoveryOptions = { registryDir?: string; hostRoot?: string };
type Selection = { storePath: string; expectedIdentity: string; launchId?: string; target?: LaunchTarget; expectedSeed?: { launchId: string; intentHash: string } };
const present = (path: string) => lstatSync(path, { throwIfNoEntry: false });
function checkedStore(path: string): string {
	if (!isAbsolute(path) || /[\x00-\x1f\x7f]/.test(path)) return launchError("projectLaunchInvalid");
	const stat = present(path);
	if (!stat) return launchError("projectLaunchStateMissing");
	if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0 || realpathSync(path) !== path) return launchError("projectLaunchStateUnsafe");
	protectedAncestors(dirname(path));
	return storeIdentity(path);
}
/** URI mode=rw, NOT an ordinary filename: SQLite must never create a disappeared target. */
export function openExistingRecoveryDatabase(path: string): DatabaseSync {
	return new DatabaseSync(pathToFileURL(path).href + "?mode=rw", { timeout: 0 });
}
function registrySelection(selector: RecoverySelector, options: RecoveryOptions): Selection {
	const root = options.registryDir ?? projectRegistryDirectory(), path = join(root, "registry.sqlite");
	let chosen: Selection | undefined;
	const explicit = "storePath" in selector;
	if (!explicit) uuid(selector.launchId);
	if (explicit) chosen = { storePath: selector.storePath, expectedIdentity: selector.expectedIdentity ?? checkedStore(selector.storePath) };
	if (!present(path)) {
		if (!chosen) return launchError("projectLaunchStateMissing");
		return chosen;
	}
	privateDirectory(root); privateFile(path);
	for (const suffix of ["-wal", "-shm", "-journal"]) if (present(path + suffix)) return launchError("projectLaunchStateUnsafe");
	const db = new DatabaseSync(pathToFileURL(path).href + "?mode=ro", { readOnly: true, timeout: 0 });
	try {
		db.exec("BEGIN");
		if (!hasLaunchOwnershipMetadata(db)) {
			if (!chosen) return launchError("projectLaunchStateMissing");
			return chosen;
		}
		if (!explicit) {
			const row = db.prepare("SELECT data FROM receipts WHERE launchId=?").get(uuid(selector.launchId)) as { data: string } | undefined;
			if (!row) return launchError("projectLaunchStateMissing");
			const receipt = JSON.parse(row.data);
			if (receipt.version !== 1 || !["prepared", "ready"].includes(receipt.stage) || typeof receipt.storePath !== "string" || typeof receipt.storeIdentity !== "string" || receipt.launchId !== selector.launchId.toLowerCase() || receipt.physicalKey !== digest({ storePath: receipt.storePath })) return launchError("projectLaunchConflict");
			chosen = { storePath: receipt.storePath, expectedIdentity: receipt.storeIdentity, launchId: uuid(receipt.launchId), target: parseTarget(receipt.target) };
		}
		const selection = chosen!, key = digest({ storePath: selection.storePath });
		const known = db.prepare("SELECT identity FROM targets WHERE physicalKey=?").get(key) as { identity: string } | undefined;
		let logicalIdentity = known?.identity;
		const rows = db.prepare("SELECT data FROM receipts WHERE json_extract(data,'$.physicalKey')=?").all(key) as Array<{ data: string }>;
		for (const row of rows) {
			const receipt = JSON.parse(row.data);
			if (receipt.version !== 1 || receipt.stage === "preparing" || receipt.storePath !== selection.storePath || receipt.physicalKey !== key || receipt.storeIdentity !== selection.expectedIdentity) return launchError("projectLaunchConflict");
			if (receipt.target !== undefined) {
				const target = parseTarget(receipt.target);
				logicalIdentity = assertProjectTargetIdentity(logicalIdentity, target, realpathSync(target.cwd));
				selection.target ??= target;
			}
			if (receipt.stateMode === "forked") {
				if (!receipt.target || typeof receipt.intentHash !== "string" || !/^[0-9a-f]{64}$/.test(receipt.intentHash)) return launchError("projectLaunchStateUnsafe");
				const seed = { launchId: uuid(receipt.launchId), intentHash: receipt.intentHash };
				if (selection.expectedSeed && canonical(selection.expectedSeed) !== canonical(seed)) return launchError("projectLaunchConflict");
				selection.expectedSeed = seed; // External original seed A, never reused receipt B or a database self-attestation.
			}
		}
		if (known && !selection.target) return launchError("projectLaunchConflict");
		if (selection.target) {
			assertProjectTargetIdentity(logicalIdentity, selection.target, realpathSync(selection.target.cwd));
			// Authoritative filesystem-only selection is safe with WAL; do not invoke the unowned SQLite guard here.
			const selected = resolveProjectTarget(selection.target);
			if (selected.state !== "existing" || selected.storePath !== selection.storePath || selected.physicalKey !== key) return launchError("projectLaunchConflict");
		}
		return selection;
	} finally { db.close(); }
}
function staleSentinel(path: string): string | undefined {
	if (!present(path)) return;
	privateFile(path);
	const stat = lstatSync(path);
	if (stat.size > 512) return launchError("projectLaunchStateUnsafe");
	let marker: { pid?: unknown; at?: unknown };
	try { marker = JSON.parse(readFileSync(path, "utf8")); } catch { return launchError("projectLaunchStateUnsafe"); }
	if (!marker || typeof marker !== "object" || Object.keys(marker).sort().join(",") !== "at,pid" || !Number.isSafeInteger(marker.pid) || Number(marker.pid) <= 0 || !Number.isSafeInteger(marker.at) || Number(marker.at) <= 0) return launchError("projectLaunchStateUnsafe");
	try { process.kill(Number(marker.pid), 0); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return fingerprint(path); }
	return launchError("projectLaunchBusy");
}
function fingerprint(path: string): string {
	const stat = lstatSync(path, { bigint: true });
	return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}
function assertIdentity(selection: Selection): void {
	if (checkedStore(selection.storePath) !== selection.expectedIdentity) launchError("projectLaunchConflict");
}
/** Owner-only offline maintenance. No Harness, storage migrations, runtime, source consent or launch replay. */
export function recoverProjectStore(selector: RecoverySelector, options: RecoveryOptions = {}) {
	const selection = registrySelection(selector, options), path = selection.storePath;
	assertIdentity(selection);
	const physicalKey = digest({ storePath: path });
	const init = join(options.registryDir ?? projectRegistryDirectory(), physicalKey);
	privateDirectory(init);
	const releaseInit = acquireFileMutex(join(init, "initialization.sqlite"));
	let releaseStore: (() => void) | undefined, releaseHost: (() => void) | undefined;
	let db: DatabaseSync | undefined, fd: number | undefined;
	try {
		releaseStore = acquireStoreLease(path);
		const host = join(options.hostRoot ?? `/tmp/sdchat-${process.getuid?.()}`, physicalKey);
		privateDirectory(host);
		releaseHost = acquireFileMutex(join(host, "host-lease.sqlite"));
		// An existing offer/generation needs the manager's retirement proof, not a guessed PID/socket verdict.
		if (present(join(host, "owner.json")) || present(join(host, "host-marker.sqlite"))) return launchError("projectLaunchConflict");
		assertIdentity(selection);
		if (canonical(registrySelection(selector, options)) !== canonical(selection)) return launchError("projectLaunchConflict");
		for (const suffix of ["-wal", "-shm", ".lock"]) if (present(path + suffix)) privateFile(path + suffix);
		if (present(path + "-journal")) return launchError("projectLaunchStateUnsafe");
		const marker = staleSentinel(path + ".lock");
		fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
		const pinned = fstatSync(fd);
		if (pinned.nlink !== 1 || `${pinned.dev}:${pinned.ino}:${pinned.birthtimeMs}` !== selection.expectedIdentity) return launchError("projectLaunchConflict");
		const header = Buffer.alloc(20);
		if (readSync(fd, header, 0, header.length, 0) !== 20 || header.subarray(0, 16).toString() !== "SQLite format 3\0" || header[18] !== 2 || header[19] !== 2) return launchError("projectLaunchStateIncompatible");
		db = openExistingRecoveryDatabase(path);
		assertIdentity(selection); // Before any database access/write; mode=rw rejects disappearance instead of creating.
		// Attach the existing WAL/SHM through SQLite before requesting exclusive mode, so SQLite owns cleanup too.
		db.prepare("SELECT name FROM sqlite_schema LIMIT 1").get();
		assertIdentity(selection);
		try { db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT"); }
		catch { return launchError("projectLaunchBusy"); }
		assertIdentity(selection);
		let bindingPresent = false;
		let preflightValidationError: ReturnType<typeof errorResult>["errorCode"] | undefined;
		if (selection.target) {
			try { bindingPresent = validateProjectDatabaseBinding(db, selection.target, selection.expectedSeed); }
			catch (error) { preflightValidationError = errorResult(error).errorCode; }
		}
		// Logical validation never authorizes launch. Physical, data-preserving maintenance has a separate outcome.
		if ((db.prepare("PRAGMA quick_check").get() as { quick_check?: string }).quick_check !== "ok") return launchError("projectLaunchStateIncompatible");
		const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number; log: number; checkpointed: number };
		if (checkpoint.busy !== 0 || checkpoint.log !== 0 || checkpoint.checkpointed !== 0) return launchError("projectLaunchBusy");
		assertIdentity(selection);
		if (marker !== undefined) {
			if (!present(path + ".lock") || fingerprint(path + ".lock") !== marker) return launchError("projectLaunchConflict");
			unlinkSync(path + ".lock"); // Only exact, proven stale SDK PID metadata, never a SQLite coordinator inode.
		}
		db.close(); db = undefined; // Retain ALL native coordinator leases through SQLite's own WAL/SHM cleanup.
		assertIdentity(selection);
		if (present(path + "-wal") || present(path + "-shm") || present(path + "-journal")) return launchError("projectLaunchStateUnsafe");
		// The inspector opens/closes a raw header fd: run it AFTER SQLite closes, so POSIX locks stay retained through cleanup.
		let stateValidation: "validated" | "blocked" | "unknown" = "unknown";
		let validationErrorCode: ReturnType<typeof errorResult>["errorCode"] | undefined;
		if (selection.target) {
			if (preflightValidationError) { stateValidation = "blocked"; validationErrorCode = preflightValidationError; }
			else try {
				validateProjectDatabase(path, selection.target, selection.expectedSeed);
				if (selection.launchId && (!bindingPresent || selection.expectedSeed)) stateValidation = "validated";
			} catch (error) { stateValidation = "blocked"; validationErrorCode = errorResult(error).errorCode; }
		}
		return { version: 1 as const, operation: "offlineWalRecovery" as const, outcome: "checkpointed" as const,
			...(selection.launchId ? { launchId: selection.launchId } : {}), storePath: path, storeIdentity: selection.expectedIdentity,
			observedAt: Date.now(), checkpoint, stateValidation, ...(validationErrorCode ? { validationErrorCode } : {}),
			newExplicitRequestRequired: true as const };
	} catch (error) {
		const code = (error as { errcode?: number }).errcode;
		if (code === 5 || code === 6) return launchError("projectLaunchBusy");
		if (code === 14) return launchError("projectLaunchStateMissing");
		if (code === 11 || code === 26) return launchError("projectLaunchStateIncompatible");
		throw error;
	} finally {
		try { db?.close(); } finally {
			if (fd !== undefined) closeSync(fd);
			try { releaseHost?.(); } finally { try { releaseStore?.(); } finally { releaseInit(); } }
		}
	}
}
