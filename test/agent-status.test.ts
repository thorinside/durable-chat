import assert from "node:assert/strict";
import { test } from "node:test";
import { agentGraphState } from "../src/agent-status.ts";
import { createMainStatusReporter, type MainState } from "../src/main-status.ts";
import { agentFixture, agentView, graph, node } from "./fixtures/agent-status.ts";
import { flush } from "./fixtures/main-status.ts";

test("Core policy counts executable agent work, not job links, sleeping reminders or dormant coordinators", () => {
	for (const phase of ["run", "report", "handoffMain", "handoffJob", "handoffJobNotify"]) {
		for (const status of ["pending", "running", "waiting", "sleeping", "completing"]) {
			assert.equal(agentGraphState(graph(node(1, "durable-chat.job", status, phase))), "idle", phase + status);
		}
	}
	assert.equal(agentGraphState(graph(node(1, "durable-chat.reminder", "sleeping", "deliver"))), "idle");
	assert.equal(agentGraphState(graph(node(1, "durable-chat.reminder", "pending", "sleep"))), "idle");
	for (const kind of ["pi.generation", "pi.tool", "pi.compaction"]) {
		for (const status of ["pending", "running"]) assert.equal(agentGraphState(graph(node(1, kind, status))), "working");
		for (const status of ["sleeping", "completing", "terminal"]) assert.equal(agentGraphState(graph(node(1, kind, status))), "idle");
		assert.equal(agentGraphState(graph(node(1, kind, "running", "request", { blocked: "missing_task" }))), "idle");
		assert.equal(agentGraphState(graph(node(1, kind, "running", "request", { abortRequested: true }))), "idle");
	}
	// A waiting agent is not itself executing. Its runnable tool/compaction/delegated child is.
	const waiting = node(1, "pi.generation", "waiting", "tools", { state: { status: "waiting", phase: "tools", on: [2], policy: "allSettled" } });
	assert.equal(agentGraphState(graph(waiting, node(2, "test.delegated", "running"))), "working");
	assert.equal(agentGraphState(graph(waiting, node(2, "test.delegated", "sleeping"))), "idle");
	assert.equal(agentGraphState(graph(waiting)), "working", "settled dependencies mean the agent continuation is ready");
	// Defensive cycle handling, without recursion or deep transcript reads.
	const cycle = node(2, "test.delegated", "waiting", "wait", { state: { status: "waiting", phase: "wait", on: [1], policy: "allSettled" } });
	assert.equal(agentGraphState(graph(waiting, cycle)), "idle");
});

test("ownership traversal is snapshot-local, ordinary, cycle-safe and separates self activity from descendant scheduling", () => {
	const holder = node(1, "pi.tool", "completing", "", { conversations: [10] });
	const child = node(2, "test.delegated", "running", "run", { owner: 1 });
	assert.equal(agentGraphState(graph(holder, child)), "working");
	assert.equal(agentGraphState(graph(holder)), "idle", "holder alone is not work");
	assert.equal(agentGraphState(graph(child)), "idle", "absent owner is not a root or cached from the previous graph");
	assert.equal(agentGraphState(graph(holder, node(3, "test.delegated", "running", "run", { conversationId: 10 }))), "working");
	for (const extra of [{ background: true }, { owner: 99 }]) {
		assert.equal(agentGraphState(graph(holder, node(3, "test.delegated", "running", "run", { conversationId: 10, ...extra }))), "idle", "conversation membership alone must not cross another owner/background boundary");
	}
	assert.equal(agentGraphState(graph(holder, node(3, "durable-chat.reminder", "pending", "sleep", { background: true, conversationId: 10 }))), "idle");
	for (const extra of [
		{ abortRequested: true },
		{ state: { status: "terminal", outcome: { status: "completed" } } },
		...(["failed", "aborted", "faulted", "orphaned"] as const).map((outcome) => ({ state: { status: "completing", outcome } })),
	]) {
		assert.equal(agentGraphState(graph(holder, { ...child, ...extra } as typeof child)), "idle");
		assert.equal(agentGraphState(graph({ ...holder, ...extra } as typeof holder, child)), "idle", "cancellation intent cascades; terminal owners are not live holders");
	}
	const middle = node(2, "test.delegated", "completing", "", { owner: 1, conversations: [20] });
	assert.equal(agentGraphState(graph(holder, middle, node(3, "test.delegated", "running", "run", { conversationId: 20 }))), "working", "multi-level ownership includes owned conversations");
	assert.equal(agentGraphState(graph({ ...holder, owner: 2 }, middle)), "idle", "ownership cycles terminate without making holders busy");
	for (const status of ["pending", "waiting", "sleeping", "completing"]) {
		const held = node(2, "test.delegated", status, "retry", {
			owner: 1, conversations: [20], blocked: status === "completing" ? undefined : "missing_task",
		});
		assert.equal(agentGraphState(graph(holder, held)), "idle", "blocked/sleeping/held invocation alone is not activity");
		for (const ownership of [{ owner: 2 }, { conversationId: 20 }]) {
			const worker = node(3, "test.worker", "running", "run", ownership);
			assert.equal(agentGraphState(graph(holder, held, worker)), "working", "blocking/sleeping a holder does not block its descendants");
			assert.equal(agentGraphState(graph(holder, held, { ...worker, background: true })), "idle", "ordinary traversal stops at background work");
			assert.equal(agentGraphState(graph(holder, { ...held, background: true }, worker)), "idle", "background holder is a boundary too");
		}
		assert.equal(agentGraphState(graph(holder, held, node(3, "test.worker", "running", "run", { owner: 99, conversationId: 20 }))), "idle", "transcript membership cannot bypass a stale owner");
		assert.equal(agentGraphState(graph({ ...holder, owner: 2 }, held)), "idle", "inactive ownership cycles terminate");
	}
	const sleep = node(2, "test.delegated", "sleeping", "retry", { owner: 1, conversations: [20] });
	assert.equal(agentGraphState(graph(holder, sleep)), "idle", "genuine future sleep alone stays idle");
	assert.equal(agentGraphState(graph(holder, sleep, node(3, "test.worker", "running", "run", { owner: 2 }))), "working");
	assert.equal(agentGraphState(graph(holder, sleep, node(3, "test.worker", "running", "run", { conversationId: 20 }))), "working", "sleeping ancestors cannot hide owned conversation work");
});

test("one graph observer aggregates Main plus multiple jobs without idle on Main's reply or a job transition", async () => {
	const sent: MainState[] = [];
	const reporter = createMainStatusReporter({ async send(state) { sent.push(state); return true; }, async release() {} }, "agents");
	const source = agentFixture(agentView(false, true));
	const detach = await reporter.watch(source.runtime); await flush();
	assert.deepEqual(sent, ["working"], "initial snapshot must not first report idle");
	source.emit(graph(node(1), node(2), node(3))); await flush();
	source.emit(graph(node(2), node(3))); await flush(); // Main finished
	source.emit(graph(node(3))); await flush(); // first job terminal (completed, failed or aborted)
	assert.deepEqual(sent, ["working"]);
	source.emit(graph()); await flush();
	source.emit(graph(node(4, "durable-chat.job", "running", "run"))); await flush(); // link before native run
	assert.deepEqual(sent, ["working", "idle"]);
	source.emit(graph(node(4, "durable-chat.job", "running", "run"), node(5))); await flush();
	source.emit(graph(node(4, "durable-chat.job", "running", "report"))); await flush();
	assert.deepEqual(sent, ["working", "idle", "working", "idle"]);
	detach?.(); await reporter.close();
	assert.equal(source.subscriptions(), 1); assert.equal(source.detaches(), 1);
});

test("Core graph reports serialize/coalesce; replacement ignores stale advances, fallback snapshots and detach", async () => {
	const sent: MainState[] = [], completions: ((ok: boolean) => void)[] = [];
	let releases = 0;
	const reporter = createMainStatusReporter({
		send: (state) => { sent.push(state); return new Promise((resolve) => completions.push(resolve)); },
		async release() { releases++; throw new Error("optional release failed"); },
	}, "agents");
	const old = agentFixture(graph(), { advance: agentView(false, true) });
	const detachOld = await reporter.watch(old.runtime);
	assert.deepEqual(sent, ["working"], "advance wins over an older idle snapshot");
	for (let i = 0; i < 20; i++) old.emit(graph(node(2), node(3)));
	old.emit(graph()); old.emit(agentView(true, true));
	const next = agentFixture(agentView(false, true));
	const detachNext = await reporter.watch(next.runtime);
	detachOld?.(); old.emit(graph());
	completions.shift()!(true); await flush();
	assert.deepEqual(sent, ["working"]); assert.equal(old.detaches(), 1);
	next.emit(graph()); assert.deepEqual(sent, ["working", "idle"]);
	const closing = reporter.close();
	next.emit(agentView(true, true)); detachNext?.();
	completions.shift()!(true); await closing; await reporter.close();
	assert.deepEqual(sent, ["working", "idle"]); assert.equal(releases, 1); assert.equal(next.detaches(), 1);
});

test("Core close during graph attachment and observer/send failures remain optional", async () => {
	const ready = Promise.withResolvers<void>();
	let sends = 0, releases = 0;
	const reporter = createMainStatusReporter({ async send() { sends++; return true; }, async release() { releases++; } }, "agents");
	const source = agentFixture(agentView(false, true), { wait: ready.promise });
	const watching = reporter.watch(source.runtime); await reporter.close(); ready.resolve(); await watching;
	assert.equal(source.detaches(), 1); assert.equal(sends, 0); assert.equal(releases, 0);
	const failed = createMainStatusReporter({ async send() { throw new Error("closed output"); }, async release() { releases++; } }, "agents");
	assert.equal(await failed.watch(agentFixture(graph(), { fail: true }).runtime), undefined);
	const retry = agentFixture(agentView(false, true));
	await failed.watch(retry.runtime); await flush(); retry.emit(agentView(false, true)); await flush();
	await failed.close(); assert.equal(releases, 1);
});
