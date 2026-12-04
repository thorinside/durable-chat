import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launchError } from "./project-launch-protocol.ts";

/** No other uid/group may replace a protected ancestor; root-owned sticky temp directories are safe. */
export function protectedAncestors(path: string): void {
	for (let current = realpathSync(path); ; current = dirname(current)) {
		const info = lstatSync(current);
		if (!info.isDirectory() || (process.getuid && info.uid !== 0 && info.uid !== process.getuid()) || ((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0)) launchError("projectLaunchStateUnsafe");
		if (current === dirname(current)) break;
	}
}
export function privateDirectory(path: string): void {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	const info = lstatSync(path);
	if (!info.isDirectory() || info.isSymbolicLink() || (process.getuid && info.uid !== process.getuid()) || (info.mode & 0o077) !== 0) launchError("projectLaunchStateUnsafe");
	protectedAncestors(path);
}
export function privateFile(path: string): void {
	const info = lstatSync(path);
	if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || (process.getuid && info.uid !== process.getuid()) || (info.mode & 0o077) !== 0) launchError("projectLaunchStateUnsafe");
}
export function physicalStorePath(path: string): string {
	const absolute = resolve(path);
	return lstatSync(absolute, { throwIfNoEntry: false }) ? realpathSync(absolute) : join(realpathSync(dirname(absolute)), basename(absolute));
}
/** Permanent inode, kernel-held ownership; never delete/replace this file, even after a crash. */
export function acquireFileMutex(path: string): () => void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	try { closeSync(openSync(path, "wx", 0o600)); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
	privateFile(path);
	const before = lstatSync(path);
	const db = new DatabaseSync(path);
	try {
		db.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
		const after = lstatSync(path);
		if (before.dev !== after.dev || before.ino !== after.ino) launchError("projectLaunchStateUnsafe");
	} catch (error) {
		db.close();
		if (error instanceof Error && "code" in error && error.code === "projectLaunchStateUnsafe") throw error;
		return launchError("projectLaunchBusy");
	}
	let released = false;
	return () => { if (!released) { released = true; db.close(); } };
}

// Separate from source directories: merely inspecting a closed store must not create a sidecar there.
// Fixed per-uid rendezvous, independent of HOME/TMPDIR/project configuration, like the owner socket.
const ownedStores = new Set<string>();
function storeLeasePath(path: string): string {
	const store = physicalStorePath(path);
	const uid = process.getuid?.();
	if (uid === undefined) return `${store}.owner-lock.sqlite`;
	const directory = join("/tmp", `dchat-store-leases-${uid}`);
	privateDirectory(directory);
	return join(directory, `${createHash("sha256").update(store).digest("hex")}.sqlite`);
}
export function ownsStoreLease(path: string): boolean { return ownedStores.has(physicalStorePath(path)); }
export function acquireStoreLease(path: string): () => void {
	const store = physicalStorePath(path);
	if (ownedStores.has(store)) return launchError("projectLaunchBusy");
	const release = acquireFileMutex(storeLeasePath(store));
	ownedStores.add(store);
	let closed = false;
	return () => { if (!closed) { closed = true; ownedStores.delete(store); release(); } };
}
/** A synchronous snapshot may read this process's already-owned store without another writer interleaving. */
export function acquireStoreInspection(path: string): () => void {
	if (!process.getuid) return launchError("projectLaunchUnsupported");
	return ownsStoreLease(path) ? () => {} : acquireFileMutex(storeLeasePath(path));
}
