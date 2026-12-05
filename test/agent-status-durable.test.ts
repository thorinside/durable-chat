import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createRegistry, defineExtension, defineTask, defineTool, Harness, type TaskGraph } from "@earendil-works/pi-durable";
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
import { agentGraphState } from "../src/agent-status.ts";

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

// Regression: pi-durable holds a returned native tool as COMPLETING until its
// ordinary owned work drains, although the generation waits only on that tool.
for (const viaConversation of [false, true]) {
	test(`real completing tool traverses ${viaConversation ? "task-owned conversation" : "task-owned child"} work, but not its future sleep`, { timeout: 15_000 }, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "dchat-core-owned-"));
		const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
		const delegated = defineTask({
			name: "test.delegated", version: 1, initial: () => ({ phase: "run" }),
			phases: {
				run: async (_task, runtime, ctx) => {
					entered.resolve(); await release.promise;
					await runtime.sleepUntil(61_000, { phase: "finish" }, ctx);
				},
				finish: async (_task, runtime, ctx) => {
					await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
				},
			},
		});
		const extension = defineExtension({ name: "test.delegation", tasks: [delegated], tools: [defineTool({
			name: "delegate", description: "Admit owned durable work and return.", parameters: obj({}), replay: "safe",
			execute: async (_args, api, ctx) => {
				if (viaConversation) {
					await api.commit(async (tx) => {
						const conversation = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
						await tx.createTask(delegated, {}, { ownership: { kind: "conversation" }, conversationId: conversation.id });
					}, ctx);
				} else {
					await api.createTask(delegated, {}, { ownership: { kind: "task", taskId: api.taskId } }, ctx);
				}
				return { output: [{ type: "text", text: "Admitted." }] };
			},
		})] });
		const faux = fauxProvider();
		faux.setResponses([fauxAssistantMessage(fauxToolCall("delegate", {}), { stopReason: "toolUse" }), fauxAssistantMessage("Done.")]);
		const models = createModels(); models.setProvider(faux.provider);
		const registry = createRegistry(); registry.install(extension);
		const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "store.sqlite")), { models, registry, now: () => 1000, onWake() {} }, context);
		const reporterStates: MainState[] = [];
		const reporter = createMainStatusReporter({ async send(state) { reporterStates.push(state); return true; }, async release() {} }, "agents");
		t.after(async () => { release.resolve(); await reporter.close(); await harness.close(context); rmSync(dir, { recursive: true, force: true }); });
		const root = await harness.root(context);
		await root.configure({ model: { provider: faux.getModel().provider, modelId: faux.getModel().id }, extensions: [extension] }, context);
		await reporter.watch({ harness, root, context } as unknown as AppRuntime); await flush();
		const running = Promise.withResolvers<TaskGraph>(), sleeping = Promise.withResolvers<TaskGraph>();
		const observation = await harness.observeTaskGraph({
			advance(call) {
				if (call.kind !== "value") return;
				const nodes = Object.values(call.value.tasks);
				if (!nodes.some((node) => node.kind === "pi.tool" && node.state.status === "completing")) return;
				if (nodes.some((node) => node.kind === "test.delegated" && node.state.status === "running")) running.resolve(call.value);
				if (nodes.some((node) => node.kind === "test.delegated" && node.state.status === "sleeping")) sleeping.resolve(call.value);
			}, end() {},
		}, context);
		t.after(() => observation.detach());
		harness.resume(); const submission = await root.submit({ type: "input", content: "delegate" }, context);
		await entered.promise; const graph = await running.promise; await flush();
		const nodes = Object.values(graph.tasks), tool = nodes.find((node) => node.kind === "pi.tool")!;
		const generation = nodes.find((node) => node.kind === "pi.generation")!, child = nodes.find((node) => node.kind === "test.delegated")!;
		assert.equal(tool.state.status === "completing" && tool.state.outcome, "completed");
		assert.equal(tool.owner, generation.id);
		assert.deepEqual(generation.state.status === "waiting" && generation.state.on, [tool.id]);
		if (viaConversation) { assert.equal(child.owner, undefined); assert.ok(tool.conversations.includes(child.conversationId)); }
		else assert.equal(child.owner, tool.id);
		assert.equal(agentGraphState(graph), "working");
		assert.deepEqual(reporterStates, ["idle", "working"], "no idle while owned execution holds Main");
		release.resolve(); const asleep = await sleeping.promise; await flush();
		assert.equal(agentGraphState(asleep), "idle", "a completing holder plus future sleep is not busy");
		assert.deepEqual(reporterStates, ["idle", "working", "idle"]);
		assert.equal((await submission.status(context)).status, "placed", "Main is still held, not finished");
		await harness.abortTask(child.id, context); await submission.wait(context); await flush();
		assert.equal(reporterStates.at(-1), "idle", "no stale ownership after the child drains");
	});
}

// Sleeping only suspends the holder's invocation, not its ordinary descendants.
// Exact runtime graph: generation WAITING -> tool COMPLETING -> delegated
// SLEEPING -> worker RUNNING, including the task-owned-conversation variant.
for (const ownership of ["task", "conversation", "none"] as const) {
	test(`real sleeping holder with ${ownership} worker ownership reports actual execution, not sleep alone`, { timeout: 15_000 }, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "dchat-core-sleep-holder-"));
		const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
		const worker = defineTask({
			name: "test.worker", version: 1, initial: () => ({ phase: "run" }),
			phases: { run: async (_task, runtime, ctx) => {
				entered.resolve(); await release.promise;
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
			} },
		});
		const delegated = defineTask({
			name: "test.delegated", version: 1, initial: () => ({ phase: "run" }),
			phases: {
				run: async (_task, runtime, ctx) => {
					await runtime.commit(async (tx) => {
						if (ownership === "conversation") {
							const conversation = await tx.createConversation({ ownership: { kind: "task", taskId: runtime.taskId } });
							await tx.createTask(worker, {}, { ownership: { kind: "conversation" }, conversationId: conversation.id });
						} else if (ownership === "task") {
							await tx.createTask(worker, {}, { ownership: { kind: "task", taskId: runtime.taskId } });
						}
						return { status: "sleeping", until: 61_000, checkpoint: { phase: "finish" } };
					}, ctx);
				},
				finish: async (_task, runtime, ctx) => {
					await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
				},
			},
		});
		const extension = defineExtension({ name: "test.delegation", tasks: [delegated, worker], tools: [defineTool({
			name: "delegate", description: "Admit owned durable work and return.", parameters: obj({}), replay: "safe",
			execute: async (_args, api, ctx) => {
				await api.createTask(delegated, {}, { ownership: { kind: "task", taskId: api.taskId } }, ctx);
				return { output: [{ type: "text", text: "Admitted." }] };
			},
		})] });
		const faux = fauxProvider();
		faux.setResponses([fauxAssistantMessage(fauxToolCall("delegate", {}), { stopReason: "toolUse" }), fauxAssistantMessage("Done.")]);
		const models = createModels(); models.setProvider(faux.provider);
		const registry = createRegistry(); registry.install(extension);
		const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "store.sqlite")), { models, registry, now: () => 1000, onWake() {} }, context);
		const states: MainState[] = [];
		const reporter = createMainStatusReporter({ async send(state) { states.push(state); return true; }, async release() {} }, "agents");
		t.after(async () => { release.resolve(); await reporter.close(); await harness.close(context); rmSync(dir, { recursive: true, force: true }); });
		const root = await harness.root(context);
		await root.configure({ model: { provider: faux.getModel().provider, modelId: faux.getModel().id }, extensions: [extension] }, context);
		await reporter.watch({ harness, root, context } as unknown as AppRuntime); await flush();
		const executing = Promise.withResolvers<TaskGraph>(), dormant = Promise.withResolvers<TaskGraph>();
		const observation = await harness.observeTaskGraph({
			advance(call) {
				if (call.kind !== "value") return;
				const nodes = Object.values(call.value.tasks);
				if (!nodes.some((node) => node.kind === "pi.tool" && node.state.status === "completing")
					|| !nodes.some((node) => node.kind === "test.delegated" && node.state.status === "sleeping")) return;
				if (nodes.some((node) => node.kind === "test.worker" && node.state.status === "running")) executing.resolve(call.value);
				if (!nodes.some((node) => node.kind === "test.worker")) dormant.resolve(call.value);
			}, end() {},
		}, context);
		t.after(() => observation.detach());
		harness.resume(); const submission = await root.submit({ type: "input", content: "delegate" }, context);
		if (ownership !== "none") {
			await entered.promise; const graph = await executing.promise; await flush();
			const nodes = Object.values(graph.tasks), generation = nodes.find((node) => node.kind === "pi.generation")!;
			const tool = nodes.find((node) => node.kind === "pi.tool")!, holder = nodes.find((node) => node.kind === "test.delegated")!;
			const child = nodes.find((node) => node.kind === "test.worker")!;
			assert.deepEqual(generation.state.status === "waiting" && generation.state.on, [tool.id]);
			assert.equal(tool.owner, generation.id); assert.equal(tool.state.status === "completing" && tool.state.outcome, "completed");
			assert.equal(holder.owner, tool.id); assert.equal(holder.state.status === "sleeping" && holder.state.until, 61_000);
			if (ownership === "conversation") { assert.equal(child.owner, undefined); assert.ok(holder.conversations.includes(child.conversationId)); }
			else assert.equal(child.owner, holder.id);
			assert.equal(child.state.status, "running"); assert.equal(child.background, false);
			assert.equal((await submission.status(context)).status, "placed");
			assert.equal(agentGraphState(graph), "working", "sleeping ancestor must not hide an executing ordinary descendant");
			assert.deepEqual(states, ["idle", "working"], "no false idle while the worker's gate remains held");
			release.resolve(); await harness.waitForTask(child.id, context);
		}
		const asleep = await dormant.promise; await flush();
		assert.equal(agentGraphState(asleep), "idle", "sleeping holder without executing descendants is genuinely dormant");
		assert.deepEqual(states, ["idle", "working", "idle"]);
		assert.equal((await submission.status(context)).status, "placed", "Main placement alone is not executable work");
		await harness.abortTask(Object.values(asleep.tasks).find((node) => node.kind === "test.delegated")!.id, context);
		await submission.wait(context); await flush(); assert.equal(states.at(-1), "idle");
	});
}
