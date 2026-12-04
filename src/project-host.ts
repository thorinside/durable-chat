import { openRuntime } from "./harness.ts";
import { resolveConfig } from "./config.ts";
import { readMcpServers } from "./mcp.ts";
import { followJobs } from "./watch.ts";
import { loadProjectReceipt, markProjectHostReady, verifyProjectHostReceipt } from "./project-state.ts";
import { launchError } from "./project-launch-protocol.ts";

const BASE = new Set(["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "DCHAT_IPC_DIR", "LANG", "LC_ALL", "LC_CTYPE"]);
const FORBIDDEN = /^(?:TMUX(?:_|$)|NODE_OPTIONS$|NODE_PATH$|DURABLE_|PI_MODEL_ID$|DCHAT_PROJECT_|SUBSTRATE_(?:EXECUTION|RUNNER|JOB|CLAIM|SOURCE|PROOF))/;
/** A clean tmux client does not clean an existing server's pane environment. Enforce again in the host. */
export function projectHostEnvironment(input: NodeJS.ProcessEnv, targetAuthVariables: readonly string[] = []): NodeJS.ProcessEnv {
	const allowed = new Set([...BASE, ...targetAuthVariables.filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !FORBIDDEN.test(name))]);
	return Object.fromEntries(Object.entries(input).filter(([name, value]) => value !== undefined && allowed.has(name) && !FORBIDDEN.test(name)));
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
	const receipt = verifyProjectHostReceipt(id);
	const original = { ...process.env };
	const base = projectHostEnvironment(original);
	// Discovery also has process.env fallbacks (notably DURABLE_MCP_CONFIG). Clean those before any config read.
	for (const name of Object.keys(process.env)) if (!(name in base)) delete process.env[name];
	Object.assign(process.env, base);
	const environment = projectHostEnvironment(original, configuredAuthVariables(receipt.storePath, receipt.cwd, base));
	Object.assign(process.env, environment);
	process.chdir(receipt.cwd);
	const runtime = await openRuntime({ storePath: receipt.storePath, cwd: receipt.cwd, announceOwner: true, redactErrors: true });
	const done = new AbortController();
	let closing: Promise<void> | undefined;
	const close = () => { closing ??= runtime.close(); done.abort(); return closing; };
	const signal = () => { void close(); };
	for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(name, signal);
	try {
		const owner = runtime.projectLaunch.hint();
		if (runtime.acpError || !owner) return launchError("projectLaunchInterrupted");
		markProjectHostReady(id, owner);
		// This is the existing graph-follow owner path, with no input or prompt admission.
		// The signal handler closes/checkpoints the runtime, causing the graph to settle/close.
		await followJobs(runtime, { follow: true, signal: done.signal });
	} finally {
		for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.removeListener(name, signal);
		await close();
	}
}
export { loadProjectReceipt };
