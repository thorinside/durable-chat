// Real receipt-host lifecycle, with explicit LiveDoc fixture transitions and no provider submissions.
import assert from "node:assert/strict";
import childProcess, { type ExecFileException, type ExecFileOptions } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { Harness, LiveDoc, AgentDoc, type TaskId } from "@earendil-works/pi-durable";
import { hostProject } from "../../src/project-host.ts";
import type { HerdrFixtureEvent } from "./herdr-observation.ts";

const emit = (event: HerdrFixtureEvent) => { process.send?.(event); };
// Child-local instrumentation of the REAL execFile call/callback, installed before hostProject.
// Only our explicit fake executable is observed; no stdout/stderr/environment enters IPC.
const execFile = childProcess.execFile, fake = process.env.HERDR_BIN_PATH;
let reportId = 0;
childProcess.execFile = ((file: string, args: string[], options: ExecFileOptions, callback: (error: ExecFileException | null, stdout: string | Buffer, stderr: string | Buffer) => void) => {
	assert.equal(file, fake, "This fixture must never execute an unregistered subprocess");
	const id = ++reportId, started = performance.now();
	emit({ fixture: "herdr", kind: "reportStart", id, args, timeoutMs: options.timeout! });
	const child = execFile(file, args, options, (error, stdout, stderr) => {
		emit({ fixture: "herdr", kind: "reportComplete", id, code: error ? error.code ?? null : 0, signal: error?.signal ?? null, killed: error?.killed ?? false });
		callback(error, stdout, stderr);
	});
	// execFile has no timeout event. Retain the actual native kill request, elapsed budget,
	// and callback termination facts rather than asserting a timeout cause we cannot observe.
	const kill = child.kill.bind(child);
	child.kill = (signal) => {
		emit({ fixture: "herdr", kind: "reportKill", id, signal: String(signal ?? "SIGTERM"), elapsedMs: Math.round(performance.now() - started) });
		return kill(signal);
	};
	child.once("spawn", () => emit({ fixture: "herdr", kind: "reportSpawn", id }));
	child.once("error", (error: NodeJS.ErrnoException) => emit({ fixture: "herdr", kind: "reportError", id, code: error.code ?? "UNKNOWN" }));
	child.once("close", (code, signal) => emit({ fixture: "herdr", kind: "reportClose", id, code, signal }));
	return child;
}) as typeof childProcess.execFile;
syncBuiltinESMExports();

const open = Harness.open;
Harness.open = async (...args: Parameters<typeof Harness.open>) => {
	const harness = await open(...args);
	const observe = harness.observeConversation.bind(harness);
	harness.observeConversation = async (id, observer, context) => {
		emit({ fixture: "herdr", kind: "observer", phase: "start" });
		try {
			const observation = await observe(id, observer, context);
			const root = await harness.root(context);
			assert.equal(root.id, id);
			assert.deepEqual((await root.agent(context)).tools.map((tool) => tool.name), ["task", "fork", "reminder"]);
			assert.equal((await harness.snapshot(AgentDoc, id, context))?.cwd, process.cwd());
			process.on("message", (state) => {
				assert.ok(state === "working" || state === "idle");
				void root.commit(async (tx) => {
					const live = await tx.doc(LiveDoc, id);
					if (state === "working") live.run = { taskId: 1 as TaskId, inputs: [], turns: 0 };
					else delete live.run;
				}, context).then(() => emit({ fixture: "herdr", kind: "transition", state }), (error) => emit({ fixture: "herdr", kind: "observer", phase: "failed", errorName: error instanceof Error ? error.name : "UnknownError" }));
			});
			emit({ fixture: "herdr", kind: "observer", phase: "ready" });
			return observation;
		} catch (error) {
			emit({ fixture: "herdr", kind: "observer", phase: "failed", errorName: error instanceof Error ? error.name : "UnknownError" });
			throw error; // Preserve the production optional-reporter error policy.
		}
	};
	return harness;
};
// Introduced after Node startup; discovery and reporter subprocesses must not inherit these.
process.env.NODE_OPTIONS = "--require /never-load-source-preload";
process.env.NODE_PATH = "/never-load-source-modules";
await hostProject(process.argv[2]!);
emit({ fixture: "herdr", kind: "hostClosed" });
process.disconnect?.();
