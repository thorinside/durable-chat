import assert from "node:assert/strict";
import { test } from "node:test";
import { createMainStatusReporter, type MainState } from "../src/main-status.ts";
import { flush, mainFixture, view } from "./fixtures/main-status.ts";
import { agentFixture, graph, node } from "./fixtures/agent-status.ts";

test("Main states serialize, coalesce streaming updates, ignore jobs, and stop before release", async () => {
	const sent: MainState[] = [], completions: ((ok: boolean) => void)[] = [];
	let releases = 0;
	const reporter = createMainStatusReporter({
		send: (state) => { sent.push(state); return new Promise((resolve) => completions.push(resolve)); },
		async release() { releases++; },
	});
	const main = mainFixture();
	const detach = await reporter.watch(main.runtime);
	assert.deepEqual(sent, ["idle"]);
	main.emit(view(true)); main.emit(view()); main.emit(view(true));
	assert.deepEqual(sent, ["idle"]);
	completions.shift()!(true); await flush();
	assert.deepEqual(sent, ["idle", "working"]);
	main.emit(view(true, true)); main.emit(view(true));
	completions.shift()!(true); await flush();
	assert.deepEqual(sent, ["idle", "working"]);
	main.emit(view(false, true));
	assert.deepEqual(sent, ["idle", "working", "idle"]);
	const closing = reporter.close();
	assert.equal(releases, 0);
	main.emit(view(true)); detach?.();
	completions.shift()!(true); await closing; await reporter.close();
	assert.equal(main.detaches(), 1); assert.equal(releases, 1);
	assert.deepEqual(sent, ["idle", "working", "idle"]);
	assert.equal(await reporter.watch(main.runtime), undefined);
});

test("latest observed Main is authoritative, runtime replacement and stale detach cannot change it", async () => {
	const sent: MainState[] = [];
	const reporter = createMainStatusReporter({ async send(state) { sent.push(state); return true; }, async release() {} });
	const old = mainFixture(view(), { advance: view(true) });
	const detachOld = await reporter.watch(old.runtime); await flush();
	assert.deepEqual(sent, ["working"], "do not replace an advance with the observer's older fallback value");
	const next = mainFixture();
	const detachNext = await reporter.watch(next.runtime); await flush();
	assert.equal(old.detaches(), 1);
	old.emit(view(true)); detachOld?.(); await flush();
	assert.deepEqual(sent, ["working", "idle"]);
	next.emit(view(true)); await flush();
	assert.deepEqual(sent, ["working", "idle", "working"]);
	detachNext?.(); next.emit(view()); await flush();
	assert.deepEqual(sent, ["working", "idle", "working"]);
	await reporter.close(); assert.equal(next.detaches(), 1);
});

test("close while observation is opening detaches its late result, and telemetry failures stay optional", async () => {
	const ready = Promise.withResolvers<void>();
	let sends = 0, releases = 0;
	const reporter = createMainStatusReporter({ async send() { sends++; return true; }, async release() { releases++; } });
	const main = mainFixture(view(), { wait: ready.promise });
	const watching = reporter.watch(main.runtime);
	await reporter.close(); ready.resolve(); await watching;
	assert.equal(main.detaches(), 1); assert.equal(sends, 0); assert.equal(releases, 0);
	const failed = mainFixture(view(), { fail: true });
	const optional = createMainStatusReporter({ async send() { throw new Error("offline"); }, async release() { releases++; } });
	assert.equal(await optional.watch(failed.runtime), undefined); await optional.close();
	assert.equal(releases, 0);
	const retry = mainFixture();
	const states: MainState[] = [];
	const retries = createMainStatusReporter({ async send(state) { states.push(state); return states.length > 1; }, async release() { releases++; } });
	await retries.watch(retry.runtime); await flush(); retry.emit(view()); await flush();
	assert.deepEqual(states, ["idle", "idle"]); await retries.close(); assert.equal(releases, 1);
});

// Pre-existing shared reporter race: a later handler of send's promise advances
// after the drain loop exits, but before finally clears the pending marker.
for (const scope of ["main", "agents"] as const) {
	for (const result of ["success", "false", "reject"] as const) {
		test(`${scope} re-drains an observation in the pending/finally gap after ${result}`, async () => {
			const gate = Promise.withResolvers<boolean>(), sent: MainState[] = [];
			let releases = 0;
			const reporter = createMainStatusReporter({
				send(state) { sent.push(state); return sent.length === 1 ? gate.promise : Promise.resolve(true); },
				async release() { releases++; },
			}, scope);
			const main = mainFixture(), agents = agentFixture(graph());
			await reporter.watch(scope === "main" ? main.runtime : agents.runtime);
			const advance = () => scope === "main" ? main.emit(view(true)) : agents.emit(graph(node(1)));
			void gate.promise.then(advance, advance);
			if (result === "reject") gate.reject(new Error("optional telemetry failed"));
			else gate.resolve(result === "success");
			await flush();
			assert.deepEqual(sent, ["idle", "working"], "no further event is needed to send the latest state");
			await flush(); assert.deepEqual(sent, ["idle", "working"], "no retry/poll loop");
			await reporter.close(); assert.equal(releases, 1);
		});
	}
	for (const action of ["detach", "close"] as const) {
		test(`${scope} ${action} still discards observations in the pending/finally gap`, async () => {
			const gate = Promise.withResolvers<boolean>(), sent: MainState[] = [];
			let releases = 0;
			const reporter = createMainStatusReporter({ send(state) { sent.push(state); return gate.promise; }, async release() { releases++; } }, scope);
			const main = mainFixture(), agents = agentFixture(graph());
			const source = scope === "main" ? main : agents;
			const detach = await reporter.watch(source.runtime);
			void gate.promise.then(() => {
				if (action === "close") void reporter.close(); else detach?.();
				if (scope === "main") main.emit(view(true)); else agents.emit(graph(node(1)));
			});
			gate.resolve(true); await flush(); await reporter.close();
			assert.deepEqual(sent, ["idle"]);
			assert.equal(source.detaches(), 1); assert.equal(releases, 1);
		});
	}
}
