import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createRegistry, defineExtension, defineTool, Harness, type TaskGraph } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { obj, str } from "@earendil-works/pi-schema";
import { createJobInCommit } from "../src/jobs.ts";
import { JobTask } from "../src/tasks.ts";
import { ReminderTools, createReminderInCommit } from "../src/reminders.ts";
import { createMainStatusReporter, type MainState } from "../src/main-status.ts";
import type { AppRuntime } from "../src/harness.ts";
import { flush } from "./fixtures/main-status.ts";

async function fixture(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "dchat-core-jobs-"));
	const gates = new Map<string, { entered: ReturnType<typeof Promise.withResolvers<void>>[]; release: ReturnType<typeof Promise.withResolvers<void>>; attempts: number }>();
	const held = defineExtension({ name: "test.held-work", tools: [defineTool({
		name: "held_work", description: "Event-gated offline task boundary.", parameters: obj({ label: str() }), replay: "safe",
		execute: async ({ label }, _api, callContext) => {
			const gate = gates.get(label)!;
			gate.entered[gate.attempts++]!.resolve();
			const aborted = Promise.withResolvers<void>();
			const onAbort = () => aborted.resolve();
			callContext.abortSignal?.addEventListener("abort", onAbort, { once: true });
			try {
				if (!callContext.abortSignal?.aborted) await Promise.race([gate.release.promise, aborted.promise]);
				callContext.abortSignal?.throwIfAborted();
			} finally { callContext.abortSignal?.removeEventListener("abort", onAbort); }
			return { output: [{ type: "text", text: "Boundary released." }] };
		},
	})] });
	const closes: (() => Promise<void>)[] = [];
	t.after(async () => {
		for (const gate of gates.values()) gate.release.resolve();
		for (const close of closes.reverse()) await close();
		rmSync(dir, { recursive: true, force: true });
	});
	async function open() {
		const faux = fauxProvider();
		const script: FauxResponseFactory = ({ messages }) => {
			faux.appendResponses([script]);
			const input = messages.findLast((message) => message.role === "user")?.content;
			if (input === "fail") return fauxAssistantMessage("", { stopReason: "error", errorMessage: "Offline deliberate failure" });
			if (input === "deferred") return fauxAssistantMessage("", { stopReason: "deferred", deferred: {
				provider: "faux", modelId: "faux-1", api: "faux", id: "offline-future-response", pollAfterMs: 60_000,
			} });
			if (typeof input === "string" && gates.has(input) && messages.at(-1)?.role !== "toolResult") {
				return fauxAssistantMessage(fauxToolCall("held_work", { label: input }), { stopReason: "toolUse" });
			}
			return fauxAssistantMessage("Finished.");
		};
		faux.setResponses([script]);
		const models = createModels(); models.setProvider(faux.provider);
		const model = { provider: faux.getModel().provider, modelId: faux.getModel().id };
		const registry = createRegistry();
		registry.install(held); registry.install(ReminderTools);
		registry.install(defineExtension({ name: "durable-chat.jobs", tasks: [JobTask] }));
		const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "store.sqlite")), {
			models, registry, now: () => 1000, onWake() {}, settings: { retry: { maxRetries: 0 }, stream: { maxRetries: 0 } },
		}, context);
		const root = await harness.root(context);
		await root.configure({ model, cwd: dir, extensions: [] }, context);
		const runtime = { harness, root, context } as unknown as AppRuntime;
		const states: MainState[] = [], legacyStates: MainState[] = [];
		const reporter = createMainStatusReporter({ async send(state) { states.push(state); return true; }, async release() {} }, "agents");
		const legacy = createMainStatusReporter({ async send(state) { legacyStates.push(state); return true; }, async release() {} });
		let current: TaskGraph = { tasks: {} }, subscriptions = 0;
		const listeners = new Set<() => void>();
		const observe = harness.observeTaskGraph.bind(harness);
		harness.observeTaskGraph = async (observer, ctx) => {
			subscriptions++;
			const result = await observe({
				advance(call, callContext) {
					observer.advance(call, callContext);
					if (call.kind === "value") { current = call.value; for (const listener of listeners) listener(); }
				}, end: (end) => observer.end(end),
			}, ctx);
			current = result.value;
			return result;
		};
		await reporter.watch(runtime); await legacy.watch(runtime); await flush();
		let closed = false;
		const close = async () => {
			if (closed) return; closed = true;
			await reporter.close(); await legacy.close(); await harness.close(context);
		};
		closes.push(close);
		const when = (predicate: (graph: TaskGraph) => boolean) => new Promise<void>((resolve) => {
			const check = () => { if (predicate(current)) { listeners.delete(check); resolve(); } };
			listeners.add(check); check();
		});
		const start = (brief: string) => root.commit((tx) => createJobInCommit(tx, brief, model, [held], dir, { maxTurns: 10, thinkingLevel: "off", autoContinue: false }), context);
		return { harness, root, states, legacyStates, close, when, start, subscriptions: () => subscriptions };
	}
	const gate = (label: string) => {
		const value = { entered: [Promise.withResolvers<void>(), Promise.withResolvers<void>()], release: Promise.withResolvers<void>(), attempts: 0 };
		gates.set(label, value); return value;
	};
	return { open, gate };
}

test("real durable jobs: Main reply, multiple gated tools, reminders, failures and cancellation aggregate without polling", { timeout: 15_000 }, async (t) => {
	const env = await fixture(t), first = env.gate("first"), second = env.gate("second");
	const session = await env.open(); const { harness, root, states, legacyStates } = session;
	const reminder = await harness.commit((tx) => createReminderInCommit(tx, { at: 61_000, message: "future only" }), context);
	harness.resume(); await session.when((graph) => graph.tasks[String(reminder)]?.state.status === "sleeping"); await flush();
	assert.deepEqual(states, ["idle"], "pending/sleeping reminder never counts");
	const a = await session.start("first"), b = await session.start("second"); harness.resume();
	await Promise.all([first.entered[0]!.promise, second.entered[0]!.promise]); await flush();
	assert.deepEqual(states, ["idle", "working"]); assert.deepEqual(legacyStates, ["idle"], "legacy ignores background tools");
	const main = await root.submit({ type: "input", content: "reply while jobs continue" }, context);
	assert.equal((await main.wait(context)).status, "done"); await flush();
	assert.deepEqual(states, ["idle", "working"], "no idle when Main finishes");
	assert.deepEqual(legacyStates, ["idle", "working", "idle"]);
	first.release.resolve(); assert.equal((await harness.waitForTask(a.taskId, context)).state.outcome.status, "completed"); await flush();
	assert.equal(states.at(-1), "working", "the other tool is still executing");
	await harness.abortTask(b.taskId, context);
	assert.equal((await harness.waitForTask(b.taskId, context)).state.outcome.status, "aborted"); await flush();
	assert.deepEqual(states, ["idle", "working", "idle"]);
	const failed = await session.start("fail");
	assert.equal((await harness.waitForTask(failed.taskId, context)).state.outcome.status, "failed"); await flush();
	assert.equal(states.at(-1), "idle", "failed job cannot leave working stuck");
	assert.equal(session.subscriptions(), 1); await session.close();
});

test("real interrupted tool resumes from durable state on runtime replacement; dormant job link alone stays idle", { timeout: 15_000 }, async (t) => {
	const env = await fixture(t), gate = env.gate("restart");
	let session = await env.open();
	const started = await session.start("restart"); await flush();
	assert.deepEqual(session.states, ["idle"], "coordinator/link admission before native run is not execution");
	session.harness.resume(); await gate.entered[0]!.promise; await flush(); assert.equal(session.states.at(-1), "working");
	await session.close();
	session = await env.open(); await flush();
	assert.deepEqual(session.states, ["working"], "safe initial recovered native task snapshot, not idle first");
	session.harness.resume(); await gate.entered[1]!.promise;
	gate.release.resolve();
	assert.equal((await session.harness.waitForTask(started.taskId, context)).state.outcome.status, "completed"); await flush();
	assert.deepEqual(session.states, ["working", "idle"]); assert.equal(gate.attempts, 2);
	await session.close();
});

test("a live job awaiting a future deferred poll is idle across reopen, despite its running coordinator", { timeout: 15_000 }, async (t) => {
	const env = await fixture(t);
	let session = await env.open();
	const started = await session.start("deferred"); session.harness.resume();
	await session.when((graph) => Object.values(graph.tasks).some((node) => node.kind === "pi.generation" && node.state.status === "sleeping"));
	await flush();
	assert.deepEqual(session.states, ["idle", "working", "idle"]);
	const task = await session.harness.getTask(started.taskId, context);
	assert.equal(task?.state.status, "running", "running coordinator is not active execution");
	await session.close(); session = await env.open(); session.harness.resume(); await flush();
	assert.deepEqual(session.states, ["idle"], "safe sleeping initial snapshot, not working from a live-job count");
	await session.harness.abortTask(started.taskId, context);
	assert.equal((await session.harness.waitForTask(started.taskId, context)).state.outcome.status, "aborted");
	await flush(); assert.deepEqual(session.states, ["idle"]); await session.close();
});
