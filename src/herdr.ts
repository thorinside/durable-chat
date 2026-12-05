import { execFile } from "node:child_process";
import { createMainStatusReporter } from "./main-status.ts";

/** Legacy Herdr custom CLI reporting; source, argv, environment and timeout stay unchanged. */
export function createHerdrReporter(env = process.env) {
	const pane = env.HERDR_PANE_ID;
	if (env.HERDR_ENV !== "1" || !pane || !env.HERDR_SOCKET_PATH) return undefined;
	const command = env.HERDR_BIN_PATH || "herdr";
	const send = (operation: string, args: string[]) => new Promise<boolean>((resolve) => {
		// Integrations must neither print over the TUI nor hold up a turn if Herdr is unavailable.
		execFile(command, ["pane", operation, pane, "--source", "dchat", "--agent", "dchat", ...args],
			{ env, timeout: 1000 }, (error) => resolve(error === null));
	});
	return createMainStatusReporter({
		send: (state) => send("report-agent", ["--state", state]),
		release: () => send("release-agent", []),
	});
}
