import type { Writable } from "node:stream";

/** Seal durable admission FIRST, then close owned transports that running invocations may be awaiting.
 * SDK 1.5 Harness.close signals/joins invocations and stores pending checkpoints, not abort outcomes.
 * Waiting for that join before closing MCP/codemode can deadlock on an uncancellable tool request.
 */
export async function closeRuntimeResources(resources: {
	acp?: () => Promise<void>; harness?: () => Promise<void>;
	mcp?: () => Promise<void>; codemode?: () => Promise<void>;
}): Promise<void> {
	const call = (f?: () => Promise<void>) => {
		try { return Promise.resolve(f?.()); } catch (error) { return Promise.reject(error); }
	};
	const results = await Promise.allSettled([call(resources.acp), call(resources.harness), call(resources.mcp), call(resources.codemode)]);
	const failed = results.find((r) => r.status === "rejected");
	if (failed?.status === "rejected") throw failed.reason;
}

export type ProjectHostLifecycleEvent = { state: "stopping"; reason: "signal" | "shutdownDeadlineExceeded"; signal?: string };
/** Best-effort diagnostic stream ONLY. Catch both synchronous write errors and asynchronous EPIPE;
 * neither may interrupt the dedicated host's cleanup. Does not suppress record/publication failures.
 */
export function projectHostDiagnosticWriter(stream: Writable, context: { launchId: string; pid: number }) {
	let unavailable = false;
	stream.on("error", () => { unavailable = true; });
	return (event: ProjectHostLifecycleEvent) => {
		if (unavailable) return;
		try { stream.write(`${JSON.stringify({ type: "projectHostLifecycle", ...context, ...event })}\n`); }
		catch { unavailable = true; }
	};
}

export const PROJECT_SHUTDOWN_GRACE_MS = 5_000;
/** Dedicated receipt-host process ONLY. No liveness probe calls this; deadline starts on an explicit signal.
 * Force-exit is crash recovery after graceful SDK close stalls, never a fabricated task outcome or receipt.
 */
export function projectHostShutdown(options: {
	stop: () => void; close: () => Promise<void>;
	exit: (code: number) => void; report: (event: ProjectHostLifecycleEvent) => void;
	graceMs?: number;
}) {
	let closing: Promise<void> | undefined, deadline: ReturnType<typeof setTimeout> | undefined;
	let requested = false;
	const close = () => closing ??= Promise.resolve().then(options.close);
	const report = (event: Parameters<typeof options.report>[0]) => {
		try { options.report(event); } catch { /* Observability cannot disable requested cleanup. */ }
	};
	return {
		close,
		request(signal: string) {
			if (requested) return;
			requested = true;
			report({ state: "stopping", reason: "signal", signal });
			options.stop(); // Stop following/admitting before awaiting ANY cleanup.
			deadline = setTimeout(() => {
				report({ state: "stopping", reason: "shutdownDeadlineExceeded" });
				options.exit(1);
			}, options.graceMs ?? PROJECT_SHUTDOWN_GRACE_MS);
			void close().catch(() => {}); // finish owns the error; no unhandled signal-handler rejection.
		},
		async finish() {
			let code = 0;
			try { await close(); } catch (error) { code = 1; throw error; }
			finally {
				if (deadline) clearTimeout(deadline);
				if (requested) options.exit(code); // No dangling owned socket/stdio handle may keep this host alive.
			}
		},
	};
}

/** Keep dedicated-host signal ownership for the entire cleanup, including an ordinary close later signalled. */
export function projectHostSignals(shutdown: ReturnType<typeof projectHostShutdown>) {
	const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
	const handlers = signals.map(name => () => shutdown.request(name));
	for (const [index, name] of signals.entries()) process.on(name, handlers[index]!);
	return async () => {
		try { await shutdown.finish(); }
		finally {
			for (const [index, name] of signals.entries()) process.removeListener(name, handlers[index]!);
		}
	};
}
