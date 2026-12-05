import type { ConversationView, Observation, Observer } from "@earendil-works/pi-durable";
import { agentGraphState } from "./agent-status.ts";
import type { AppRuntime } from "./harness.ts";

export type MainState = "idle" | "working";

/** One observer/serialized transport per interactive host, across runtime replacements.
 * Legacy retains Main-only semantics; Core opts into the atomic, transcript-free task graph.
 */
export function createMainStatusReporter(transport: {
	send(state: MainState): Promise<boolean>;
	release(): Promise<unknown>;
}, scope: "main" | "agents" = "main") {
	let desired: MainState | undefined;
	let reported: MainState | undefined;
	let pending: Promise<void> | undefined;
	let revision = 0;
	let attempted = false;
	let closed = false;
	let generation = 0;
	let detach: (() => void) | undefined;
	let closing: Promise<void> | undefined;

	function update(state: MainState) {
		desired = state;
		revision++;
		if (closed || pending || desired === reported) return;
		let drainedRevision = revision;
		attempted = true;
		// Serialize reports and coalesce streaming updates instead of reporting per delta.
		pending = (async () => {
			while (!closed && desired !== undefined && desired !== reported) {
				const next = desired;
				drainedRevision = revision;
				let sent = false;
				try { sent = await transport.send(next); } catch { /* Optional telemetry. */ }
				if (!sent) { reported = undefined; break; }
				reported = next;
			}
		})().finally(() => {
			pending = undefined;
			// An observer may advance after the loop exits but before this microtask.
			// Re-drain only a new observation, never spin/retry a failed send by itself.
			if (desired !== undefined && revision !== drainedRevision) update(desired);
		});
	}

	function stopWatching() {
		generation++;
		desired = undefined; // Do not drain an old runtime while its replacement is opening.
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
				async function attach<T>(observe: (observer: Observer<T>) => Promise<Observation<T>>, stateOf: (value: T) => MainState) {
					let advanced = false;
					const observation = await observe({
						advance(call) {
							if (closed || current !== generation || call.kind !== "value") return;
							advanced = true;
							update(stateOf(call.value));
						},
						end() {},
					});
					if (closed || current !== generation) { observation.detach(); return; }
					detach = () => observation.detach();
					if (!advanced) update(stateOf(observation.value));
				}
				if (scope === "agents") {
					// A single atomic graph revision covers Main AND jobs; no transient idle
					// from racing Main/job observers, link lookups, or transcript subscriptions.
					await attach((observer) => runtime.harness.observeTaskGraph(observer, runtime.context), agentGraphState);
				} else {
					await attach(
						(observer) => runtime.harness.observeConversation(runtime.root.id, observer, runtime.context),
						(view: ConversationView) => (view.docs["pi.live"] as { run?: unknown } | undefined)?.run ? "working" : "idle",
					);
				}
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
				if (attempted) { try { await transport.release(); } catch { /* Optional telemetry. */ } }
			})();
			return closing;
		},
	};
}
