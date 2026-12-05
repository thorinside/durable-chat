import assert from "node:assert/strict";
import { test } from "node:test";
import { createMainStatusReporter, type MainState } from "../src/main-status.ts";
import { flush, mainFixture, view } from "./fixtures/main-status.ts";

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
