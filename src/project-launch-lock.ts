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
