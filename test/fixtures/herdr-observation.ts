import assert from "node:assert/strict";

/** Test-only IPC. Never carries environment, transcripts, callback output or configuration. */
export type HerdrFixtureEvent =
	| { fixture: "herdr"; kind: "observer"; phase: "start" | "ready" | "failed"; errorName?: string }
	| { fixture: "herdr"; kind: "transition"; state: "working" | "idle" }
	| { fixture: "herdr"; kind: "reportStart"; id: number; args: string[]; timeoutMs: number }
	| { fixture: "herdr"; kind: "reportSpawn"; id: number }
	| { fixture: "herdr"; kind: "reportKill"; id: number; signal: string; elapsedMs: number }
	| { fixture: "herdr"; kind: "reportError"; id: number; code: string }
	| { fixture: "herdr"; kind: "reportComplete"; id: number; code: string | number | null; signal: string | null; killed: boolean }
	| { fixture: "herdr"; kind: "reportClose"; id: number; code: number | null; signal: string | null }
	| { fixture: "herdr"; kind: "hostReady" | "hostClosed" };

export const reportArgs = (state: "idle" | "working") => ["pane", "report-agent", "w1:p2", "--source", "dchat", "--agent", "dchat", "--state", state];
export const releaseArgs = ["pane", "release-agent", "w1:p2", "--source", "dchat", "--agent", "dchat"];

/** Event-driven expectations with one bounded watchdog, not a count-polling readiness guess. */
export class HerdrObservation {
	private events: HerdrFixtureEvent[] = [];
	private starts: Extract<HerdrFixtureEvent, { kind: "reportStart" }>[] = [];
	private failure?: Error;
	private changed = new Set<() => void>();
	private expected: string[][];
	private exitCode: number;
	private signal?: AbortSignal;
	constructor(expected: string[][], exitCode: number, signal?: AbortSignal) {
		this.expected = expected; this.exitCode = exitCode; this.signal = signal;
	}

	describe(): string {
		return JSON.stringify({ invocationCount: this.starts.length, invocations: this.starts.map(({ id, args, timeoutMs }) => ({ id, args, timeoutMs })), events: this.events, failure: this.failure?.message });
	}

	receive(event: HerdrFixtureEvent): void {
		if (this.events.length >= 64) { this.fail("Fixture event bound exceeded"); return; }
		this.events.push(event);
		try {
			if (event.kind === "reportStart") {
				this.starts.push(event);
				assert.equal(event.id, this.starts.length, "Unexpected subprocess ID");
				assert.deepEqual(event.args, this.expected[this.starts.length - 1], "Unexpected/duplicate reporter invocation");
				assert.equal(event.timeoutMs, 1000, "Production subprocess budget changed");
			}
			if (event.kind === "observer" && event.phase === "failed") throw new Error(`Observer failed: ${event.errorName}`);
			if (event.kind === "reportError") throw new Error(`Reporter subprocess error: ${event.code}`);
			if (event.kind === "reportComplete") {
				// Keep native callback termination facts, not an invented timeout verdict: killed+signal
				// can indicate the execFile budget, but the callback alone does not prove its cause.
				assert.equal(event.killed, false, "Reporter subprocess killed (see timeoutMs/signal)");
				assert.equal(event.signal, null, "Reporter subprocess signalled");
				assert.equal(event.code, this.exitCode, "Reporter subprocess rejected");
			}
		} catch (error) { this.fail((error as Error).message); }
		this.notify();
	}

	fail(reason: string): void {
		this.failure ??= new Error(reason);
		this.notify();
	}

	private notify(): void { for (const check of [...this.changed]) check(); }

	wait(label: string, ready: (events: readonly HerdrFixtureEvent[]) => boolean): Promise<void> {
		return new Promise((resolve, reject) => {
			const finish = (error?: Error) => {
				clearTimeout(timer); this.changed.delete(check); this.signal?.removeEventListener("abort", aborted);
				if (error) reject(new Error(`${label}: ${error.message}; ${this.describe()}`)); else resolve();
			};
			const check = () => {
				if (this.failure) finish(this.failure);
				else if (ready(this.events)) finish();
				else if (this.events.some((e) => e.kind === "hostClosed")) finish(new Error("Host closed before expected acknowledgement"));
			};
			const aborted = () => finish(new Error("Test aborted before acknowledgement"));
			// Same 3000ms bound as the old 300 x 10ms polling loop; no retry or timeout extension.
			const timer = setTimeout(() => finish(new Error("Fixture acknowledgement deadline")), 3000);
			this.changed.add(check); this.signal?.addEventListener("abort", aborted, { once: true });
			if (this.signal?.aborted) aborted(); else check();
		});
	}

	async report(id: number): Promise<void> {
		await this.wait(`Reporter completion ${id}`, (events) => events.some((e) => e.kind === "reportComplete" && e.id === id));
		assert.equal(this.starts.length, id, this.describe());
	}

	assertComplete(): void {
		if (this.failure) throw new Error(`${this.failure.message}; ${this.describe()}`);
		assert.deepEqual(this.starts.map((e) => e.args), this.expected, this.describe());
		for (const start of this.starts) {
			assert.ok(this.events.some((e) => e.kind === "reportComplete" && e.id === start.id), this.describe());
			assert.ok(this.events.some((e) => e.kind === "reportClose" && e.id === start.id), this.describe());
		}
	}
}
