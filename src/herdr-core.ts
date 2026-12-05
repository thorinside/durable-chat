import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { protectedAncestors } from "./project-launch-lock.ts";
import { createMainStatusReporter } from "./main-status.ts";
import { createHerdrReporter } from "./herdr.ts";

/** Terminal identity, not hc CLI endpoint selection (HC_SOCKET/HC_SESSION) or TERM_PROGRAM.
 * Validate without connecting, starting a daemon, reading Core config, or executing a binary.
 * These are same-account provenance checks, not proof of exclusive ownership of PTY status.
 */
export function coreTerminalEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
	const id = env.HC_TERMINAL_ID, socket = env.HC_TERMINAL_SOCKET;
	if (!id || !/^t[1-9][0-9bcdfghjkmnpqrstvwxyz]{0,6}$/.test(id)
		|| !socket || !isAbsolute(socket) || /[\x00-\x1f\x7f]/.test(socket)) return;
	try {
		const info = lstatSync(socket);
		if (!process.getuid || !info.isSocket() || info.uid !== process.getuid() || (info.mode & 0o022) !== 0) return;
		protectedAncestors(dirname(socket));
		return { HC_TERMINAL_ID: id, HC_TERMINAL_SOCKET: realpathSync(socket) };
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
	});
}

/** Interactive entry points only. Core PTY context wins over stale legacy pane metadata.
 * Without it, preserve the legacy reporter (including legacy non-TTY receipt hosts).
 */
export function createTerminalStatusReporter(env = process.env, input: Input = process.stdin, output: Output = process.stdout) {
	return createCoreReporter(env, input, output) ?? createHerdrReporter(env);
}
