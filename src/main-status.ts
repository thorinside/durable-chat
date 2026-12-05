import type { ConversationView } from "@earendil-works/pi-durable";
import type { AppRuntime } from "./harness.ts";

export type MainState = "idle" | "working";

/** One Main observer/serialized transport for an interactive host, across runtime replacements. */
export function createMainStatusReporter(transport: {
	send(state: MainState): Promise<boolean>;
	release(): Promise<unknown>;
}) {
	let desired: MainState | undefined;
	let reported: MainState | undefined;
	let pending: Promise<void> | undefined;
	let attempted = false;
	let closed = false;
	let generation = 0;
	let detach: (() => void) | undefined;
	let closing: Promise<void> | undefined;

	function update(view: ConversationView) {
		// Same live Main document as ACP's session_info_update. Jobs do not count as Main turns.
		const live = view.docs["pi.live"] as { run?: unknown } | undefined;
		desired = live?.run ? "working" : "idle";
		if (closed || pending || desired === reported) return;
		attempted = true;
		// Serialize reports and coalesce streaming updates instead of reporting per delta.
		pending = (async () => {
			while (!closed && desired !== undefined && desired !== reported) {
				const next = desired;
				let sent = false;
				try { sent = await transport.send(next); } catch { /* Optional telemetry. */ }
				if (!sent) { reported = undefined; break; }
				reported = next;
			}
		})().finally(() => { pending = undefined; });
	}

	function stopWatching() {
		generation++;
		const stop = detach;
		detach = undefined;
		try { stop?.(); } catch { /* Optional observer must not prevent runtime cleanup. */ }
	}

	return {
		async watch(runtime: AppRuntime): Promise<(() => void) | undefined> {
			if (closed) return;
			stopWatching();
			const current = generation;
			try {
				let advanced = false;
				const observation = await runtime.harness.observeConversation(runtime.root.id, {
					advance(call) {
						if (closed || current !== generation || call.kind !== "value") return;
						advanced = true;
						update(call.value);
					},
					end() {},
				}, runtime.context);
				if (closed || current !== generation) { observation.detach(); return; }
				detach = () => observation.detach();
				if (!advanced) update(observation.value);
				return () => { if (current === generation) stopWatching(); };
			} catch {
				// Optional telemetry must never prevent the interactive session.
				return undefined;
			}
		},
		close(): Promise<void> {
			if (closing) return closing;
			closed = true;
			stopWatching();
			closing = (async () => {
				await pending;
				if (attempted) await transport.release();
			})();
			return closing;
		},
	};
}
