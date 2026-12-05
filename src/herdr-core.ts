import { lstatSync, readlinkSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { createMainStatusReporter } from "./main-status.ts";
import { createHerdrReporter } from "./herdr.ts";

/** Check every traversed directory, not just realpath's final ancestry. Only root-owned
 * directory aliases (e.g. macOS /tmp) are followed; their targets are checked too.
 * Sticky root-owned temp directories protect existing same-user entries from replacement.
 * Private protection must remain in the FINAL ancestry, not a directory left via `..`.
 */
function coreSocketParent(path: string, uid: number): { path: string; privateAncestor: boolean } | undefined {
	let current = "/", links = 0;
	const trusted = (info: Stats) => info.isDirectory() && (info.uid === 0 || info.uid === uid)
		&& ((info.mode & 0o022) === 0 || (info.uid === 0 && (info.mode & 0o1000) !== 0));
	const ancestry = [lstatSync(current)], pending = path.split("/");
	if (!trusted(ancestry[0]!)) return;
	while (pending.length) {
		const part = pending.shift()!;
		if (!part || part === ".") continue;
		if (part === "..") { current = dirname(current); if (ancestry.length > 1) ancestry.pop(); continue; }
		const next = join(current, part), info = lstatSync(next);
		if (info.isSymbolicLink()) {
			if (info.uid !== 0 || ++links > 40) return;
			const target = readlinkSync(next);
			if (isAbsolute(target)) { current = "/"; ancestry.length = 1; }
			pending.unshift(...target.split("/"));
			continue;
		}
		if (!trusted(info)) return;
		current = next; ancestry.push(info);
	}
	return { path: current, privateAncestor: ancestry.some((info) => info.uid === uid && (info.mode & 0o077) === 0) };
}

/** Terminal identity, not hc CLI endpoint selection (HC_SOCKET/HC_SESSION) or TERM_PROGRAM.
 * Validate without connecting, starting a daemon, reading Core config, or executing a binary.
 * These are same-account provenance checks, not proof of exclusive ownership of PTY status.
 */
export function coreTerminalEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
	const id = env.HC_TERMINAL_ID, socket = env.HC_TERMINAL_SOCKET;
	if (!id || !/^t[1-9][0-9bcdfghjkmnpqrstvwxyz]{0,6}$/.test(id)
		|| !socket || !isAbsolute(socket) || /[\x00-\x1f\x7f]/.test(socket)) return;
	try {
		if (!process.getuid) return;
		const uid = process.getuid(), parent = coreSocketParent(dirname(socket), uid);
		if (!parent) return;
		const physicalSocket = join(parent.path, basename(socket)), info = lstatSync(physicalSocket);
		if (!info.isSocket() || info.uid !== uid || ((info.mode & 0o022) !== 0 && !parent.privateAncestor)) return;
		return { HC_TERMINAL_ID: id, HC_TERMINAL_SOCKET: physicalSocket };
	} catch { return; }
}

type Input = { isTTY?: boolean };
type Output = Input & { write(data: string): unknown };

/** Fixed, complete OSC frames on the rendering stream: no text, cursor movement, OSC 8 or OSC 52.
 * ProcessTerminal.write and TuiAltScreen render whole frames synchronously to the same stdout;
 * JS callbacks cannot interleave inside those writes. Do not put status in render/copy content or
 * use ProcessTerminal.setProgramStatus: its stop() emits a destructive, unscoped root clear.
 */
export function createCoreReporter(env = process.env, input: Input = process.stdin, output: Output = process.stdout) {
	if (input.isTTY !== true || output.isTTY !== true || !coreTerminalEnvironment(env)) return;
	return createMainStatusReporter({
		async send(state) {
			try { output.write(`\x1b]7501;state=${state}:app=dchat\x1b\\`); return true; }
			catch { return false; }
		},
		async release() {
			// Core v0.1.23 root clear removes ALL child records, even another program's.
			// Neither app=dchat nor HC metadata is an ownership/CAS token. Emit no clear:
			// stop our observer; Core resets status on program exit / root-shell return.
		},
	}, "agents");
}

/** Interactive entry points only. Core PTY context wins over stale legacy pane metadata.
 * Without it, preserve the legacy reporter (including legacy non-TTY receipt hosts).
 */
export function createTerminalStatusReporter(env = process.env, input: Input = process.stdin, output: Output = process.stdout) {
	return createCoreReporter(env, input, output) ?? createHerdrReporter(env);
}
