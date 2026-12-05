import { projectHostDiagnosticWriter, projectHostShutdown, projectHostSignals } from "./project-host-shutdown.ts";
import { openRuntime, type AppRuntime } from "./harness.ts";
import type { InteractiveExit } from "./reboot.ts";
import type { RuntimeNotice } from "./models.ts";
import { resolveConfig } from "./config.ts";
import { readMcpServers } from "./mcp.ts";
import { followJobs } from "./watch.ts";
import { loadProjectReceipt, markProjectHostReady, storeIdentity, verifyProjectHostReceipt } from "./project-state.ts";
import { journalLaunchAttempt, readLaunchReceiptTrace, recordHostObservation, type LaunchJournalEvent } from "./project-launch-journal.ts";
import { ownerAddress } from "./acp.ts";
import { launchError, uuid } from "./project-launch-protocol.ts";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute } from "node:path";
import { protectedAncestors } from "./project-launch-lock.ts";
import { coreTerminalEnvironment, createTerminalStatusReporter } from "./herdr-core.ts";

const BASE = new Set(["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "DCHAT_IPC_DIR", "LANG", "LC_ALL", "LC_CTYPE"]);
const FORBIDDEN = /^(?:TMUX(?:_|$)|NODE_OPTIONS$|NODE_PATH$|HERDR_|HC_|DURABLE_|PI_MODEL_ID$|DCHAT_PROJECT_|SUBSTRATE_(?:EXECUTION|RUNNER|JOB|CLAIM|SOURCE|PROOF))/;
/** A clean tmux client does not clean an existing server's pane environment. Enforce again in the host. */
export function projectHostEnvironment(input: NodeJS.ProcessEnv, targetAuthVariables: readonly string[] = []): NodeJS.ProcessEnv {
	const allowed = new Set([...BASE, ...targetAuthVariables.filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !FORBIDDEN.test(name))]);
	return Object.fromEntries(Object.entries(input).filter(([name, value]) => value !== undefined && allowed.has(name) && !FORBIDDEN.test(name)));
}
/** Optional telemetry only: never restore this context into target config/MCP/provider discovery. */
export function projectHerdrEnvironment(input: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
	const names = ["HERDR_ENV", "HERDR_PANE_ID", "HERDR_SOCKET_PATH", "HERDR_BIN_PATH"];
	if (names.every((name) => input[name] === undefined)) return;
	try {
		const pane = input.HERDR_PANE_ID, socket = input.HERDR_SOCKET_PATH, command = input.HERDR_BIN_PATH;
		const absolute = (value: string | undefined): value is string => !!value && isAbsolute(value) && !/[\x00-\x1f\x7f]/.test(value);
		if (input.HERDR_ENV !== "1" || !pane || !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,255}$/.test(pane) || !absolute(socket)) throw new Error();
		const info = lstatSync(socket);
		if (!info.isSocket() || !process.getuid || info.uid !== process.getuid() || (info.mode & 0o022) !== 0) throw new Error();
		protectedAncestors(dirname(socket));
		let trustedCommand = command;
		if (command !== undefined) {
			if (!absolute(command)) throw new Error();
			const bin = statSync(command);
			if (!bin.isFile() || (bin.uid !== 0 && bin.uid !== process.getuid()) || (bin.mode & 0o022) !== 0 || (bin.mode & 0o111) === 0) throw new Error();
			// An untrusted location skips only the binary; the pane/socket telemetry is still recorded.
			if (!launcherBinaryAncestors(dirname(realpathSync(command)))) {
				trustedCommand = undefined;
				process.stderr.write("Herdr status reporting skips HERDR_BIN_PATH: its directory is writable by other users.\n");
			}
		}
		const paths = (input.PATH ?? "/usr/bin:/bin").split(delimiter).filter((path) => {
			try {
				if (!absolute(path)) return false;
				const directory = statSync(path);
				if (!directory.isDirectory() || (directory.mode & 0o022) !== 0) return false;
				protectedAncestors(path); return true;
			} catch { return false; }
		});
		return { HERDR_ENV: "1", HERDR_PANE_ID: pane, HERDR_SOCKET_PATH: realpathSync(socket),
			...(trustedCommand === undefined ? {} : { HERDR_BIN_PATH: realpathSync(trustedCommand) }), PATH: paths.length ? paths.join(delimiter) : "/usr/bin:/bin" };
	} catch {
		// Missing metadata is normal for manual callers; malformed metadata disables only optional reporting.
		process.stderr.write("Herdr reporting disabled: invalid pane reporting metadata.\n");
		return;
	}
}
/** The launcher passes the Herdr binary it already resolved and executes itself. Package-manager prefixes
 * such as Homebrew's are group-writable by design, so accept directories owned by root or this user that
 * are not world-writable (sticky directories excepted). Foreign owners and world-writable paths fail.
 */
function launcherBinaryAncestors(path: string): boolean {
	for (let current = realpathSync(path); ; current = dirname(current)) {
		const info = lstatSync(current);
		if (!info.isDirectory() || (process.getuid && info.uid !== 0 && info.uid !== process.getuid())
			|| ((info.mode & 0o002) !== 0 && (info.mode & 0o1000) === 0)) return false;
		if (current === dirname(current)) return true;
	}
}
function configuredAuthVariables(storePath: string, cwd: string, base: NodeJS.ProcessEnv): string[] {
	const config = resolveConfig({ cwd, store: storePath }, base);
	const names = config.providers.flatMap((provider) => provider.apiKeyEnv ? [provider.apiKeyEnv] : []);
	// Normal target MCP configuration may reference operator environment. Never persist or print values.
	const entries = readMcpServers(config.mcp.configPath, [], cwd);
	for (const name of config.mcp.servers) {
		const value = entries[name];
		if (!value) continue;
		for (const match of JSON.stringify(value).matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) names.push(match[1]!);
	}
	return names;
}
/** Fixed receipt entry point for tmux direct argv; never a shell command or arbitrary cwd/store selector. */
export async function hostProject(id: string): Promise<void> {
	const context: Omit<LaunchJournalEvent, "version" | "eventId" | "at" | "outcome" | "errorCode"> = { launchId: uuid(id), stage: "host", ...readLaunchReceiptTrace(id) };
	return journalLaunchAttempt(context, () => runProjectHost(id, context));
}
async function runProjectHost(id: string, context: Partial<LaunchJournalEvent>): Promise<void> {
	const report = projectHostDiagnosticWriter(process.stderr, { launchId: id, pid: process.pid });
	const receipt = verifyProjectHostReceipt(id);
	Object.assign(context, { paths: { cwd: receipt.cwd, storePath: receipt.storePath } });
	const original = { ...process.env };
	// Capture validated, telemetry-only context before sanitization. Never restore HC_* to discovery.
	const core = coreTerminalEnvironment(original);
	const reporting = core && hostPresentation(process.stdin, process.stdout) === "chat" ? core : projectHerdrEnvironment(original);
	const base = projectHostEnvironment(original);
	// Discovery also has process.env fallbacks (notably DURABLE_MCP_CONFIG). Clean those before any config read.
	for (const name of Object.keys(process.env)) if (!(name in base)) delete process.env[name];
	Object.assign(process.env, base);
	const environment = projectHostEnvironment(original, configuredAuthVariables(receipt.storePath, receipt.cwd, base));
	Object.assign(process.env, environment);
	process.chdir(receipt.cwd);
	const runtime = await openRuntime({ storePath: receipt.storePath, cwd: receipt.cwd, announceOwner: true, redactErrors: true });
	const reporter = reporting ? createTerminalStatusReporter(reporting) : undefined;
	const done = new AbortController();
	let detachReporter: (() => void) | undefined;
	const shutdown = projectHostShutdown({
		stop: () => { done.abort(); },
		close: async () => {
			try { detachReporter?.(); } catch { /* Optional observer must not prevent runtime cleanup. */ }
			try { await runtime.close(); } finally { await reporter?.close(); }
		},
		exit: (code) => process.exit(code),
		report,
	});
	const finishShutdown = projectHostSignals(shutdown);
	try {
		const owner = runtime.projectLaunch.hint();
		if (runtime.acpError || !owner) return launchError("projectLaunchInterrupted");
		detachReporter = await reporter?.watch(runtime);
		markProjectHostReady(id, owner);
		try {
			recordHostObservation({ version: 1, launchId: receipt.launchId, ...owner, hostPid: process.pid, observedAt: Date.now(),
				cwd: receipt.cwd, storePath: receipt.storePath, physicalKey: receipt.physicalKey, storeIdentity: storeIdentity(runtime.storePath), acpEndpoint: ownerAddress(runtime.storePath),
				...(reporting?.HERDR_SOCKET_PATH ? { paneId: reporting.HERDR_PANE_ID, serverSocket: reporting.HERDR_SOCKET_PATH, serverLocation: dirname(reporting.HERDR_SOCKET_PATH!) } : {}) });
		} catch { process.stderr.write("Launch host metadata could not be recorded.\n"); }
		// In a terminal (a Herdr pane) the hosted Main is the project's ordinary chat. Without one, keep the
		// graph-follow owner path, with no input or prompt admission. Either way the signal handler
		// closes/checkpoints the runtime, causing the graph to settle/close.
		if (hostPresentation(process.stdin, process.stdout) === "chat") await hostedChat(runtime, done.signal);
		else await followJobs(runtime, { follow: true, signal: done.signal });
	} finally {
		await finishShutdown();
	}
}
export { loadProjectReceipt };

export function hostPresentation(stdin: { isTTY?: boolean }, stdout: { isTTY?: boolean }): "chat" | "jobs" {
	return stdin.isTTY === true && stdout.isTTY === true ? "chat" : "jobs";
}
export const HOSTED_RUNTIME_LOCKED = "Not available in a Substrate-hosted Main: it would replace the runtime Substrate launched. Quit, then relaunch from Substrate to change it.";
type StartChat = (runtime: AppRuntime, notice: RuntimeNotice | undefined, options: { signal: AbortSignal }) => Promise<InteractiveExit>;
/** The normal dchat TUI on the hosted runtime. Quit ends the host, exactly as quitting dchat ends Main.
 * Reboot, rollback and model/provider switches would close and reopen the runtime, replacing the owner
 * identity the launch reported ready, so they are declined in place and the chat continues.
 */
export async function hostedChat(runtime: AppRuntime, signal: AbortSignal, start?: StartChat): Promise<void> {
	const open = start ?? (await import("./tui/main.ts")).runTui;
	let notice: RuntimeNotice | undefined;
	while (!signal.aborted) {
		const exit = await open(runtime, notice, { signal });
		if (exit === "quit") return;
		notice = { text: HOSTED_RUNTIME_LOCKED, error: true };
	}
}
