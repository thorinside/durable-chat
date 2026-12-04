import { execFile } from "node:child_process";
import type { ConversationView } from "@earendil-works/pi-durable";
import type { AppRuntime } from "./harness.ts";

type State = "idle" | "working";

/** One reporter for the interactive CLI, even when it replaces its runtime. */
export function createHerdrReporter(env = process.env) {
	const pane = env.HERDR_PANE_ID;
	if (env.HERDR_ENV !== "1" || !pane || !env.HERDR_SOCKET_PATH) return undefined;
	const command = env.HERDR_BIN_PATH || "herdr";
	const send = (operation: string, args: string[]) => new Promise<boolean>((resolve) => {
		// Integrations must neither print over the TUI nor hold up a turn if Herdr is unavailable.
		execFile(command, ["pane", operation, pane, "--source", "dchat", "--agent", "dchat", ...args],
			{ env, timeout: 1000 }, (error) => resolve(error === null));
	});
	let desired: State | undefined;
	let reported: State | undefined;
	let pending: Promise<void> | undefined;
	let attempted = false;
	let closed = false;

	function update(view: ConversationView) {
		// Same live Main document as ACP's session_info_update. Jobs do not count as Main turns.
		const live = view.docs["pi.live"] as { run?: unknown } | undefined;
		desired = live?.run ? "working" : "idle";
		if (closed || pending || desired === reported) return;
		attempted = true;
		// Serialize reports and coalesce streaming updates instead of spawning per delta.
		pending = (async () => {
			while (!closed && desired !== undefined && desired !== reported) {
				const next = desired;
				if (!await send("report-agent", ["--state", next])) {
					reported = undefined;
					break;
				}
				reported = next;
			}
		})().finally(() => { pending = undefined; });
	}

	return {
		async watch(runtime: AppRuntime): Promise<(() => void) | undefined> {
			try {
				let advanced = false;
				const observation = await runtime.harness.observeConversation(runtime.root.id, {
					advance(call) {
						if (call.kind !== "value") return;
						advanced = true;
						update(call.value);
					},
					end() {},
				}, runtime.context);
				if (!advanced) update(observation.value);
				return () => observation.detach();
			} catch {
				// Herdr is optional; a failed observer must not prevent the interactive session.
				return undefined;
			}
		},
		async close(): Promise<void> {
			closed = true;
			await pending;
			if (attempted) await send("release-agent", []);
		},
	};
}
