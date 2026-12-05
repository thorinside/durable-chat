import { test } from "node:test";
import assert from "node:assert/strict";
import { HerdrObservation, reportArgs, releaseArgs } from "./fixtures/herdr-observation.ts";

// Deterministic traps for the harness, not claims about the lost historical failure.
test("Herdr fixture retains zero invocations and observer phase when the host closes without a report", async () => {
	const observation = new HerdrObservation([reportArgs("idle"), releaseArgs], 0);
	const rejected = assert.rejects(observation.report(1), (error: Error) => {
		assert.match(error.message, /Host closed before expected acknowledgement/);
		assert.match(error.message, /"invocationCount":0/);
		assert.match(error.message, /"phase":"ready"/);
		return true;
	});
	observation.receive({ fixture: "herdr", kind: "observer", phase: "ready" });
	observation.receive({ fixture: "herdr", kind: "hostClosed" });
	await rejected;
});

test("Herdr fixture rejects an extra idle invocation immediately instead of polling for an exact count", async () => {
	const observation = new HerdrObservation([reportArgs("idle"), reportArgs("working"), releaseArgs], 0);
	observation.receive({ fixture: "herdr", kind: "reportStart", id: 1, args: reportArgs("idle"), timeoutMs: 1000 });
	observation.receive({ fixture: "herdr", kind: "reportComplete", id: 1, code: 0, signal: null, killed: false });
	const rejected = assert.rejects(observation.report(2), (error: Error) => {
		assert.match(error.message, /Unexpected\/duplicate reporter invocation/);
		assert.match(error.message, /"invocationCount":2/);
		assert.match(error.message, /"id":2,"args":\["pane","report-agent"/);
		return true;
	});
	observation.receive({ fixture: "herdr", kind: "reportStart", id: 2, args: reportArgs("idle"), timeoutMs: 1000 });
	await rejected;
});

test("Herdr fixture exposes subprocess rejection and native budget termination facts without output", async () => {
	const observation = new HerdrObservation([reportArgs("idle")], 0);
	observation.receive({ fixture: "herdr", kind: "reportStart", id: 1, args: reportArgs("idle"), timeoutMs: 1000 });
	const rejected = assert.rejects(observation.report(1), /Reporter subprocess rejected.*"code":7/s);
	observation.receive({ fixture: "herdr", kind: "reportComplete", id: 1, code: 7, signal: null, killed: false });
	await rejected;
	const killed = new HerdrObservation([reportArgs("idle")], 0);
	killed.receive({ fixture: "herdr", kind: "reportStart", id: 1, args: reportArgs("idle"), timeoutMs: 1000 });
	const terminated = assert.rejects(killed.report(1), /Reporter subprocess killed.*"timeoutMs":1000.*"signal":"SIGTERM","killed":true/s);
	killed.receive({ fixture: "herdr", kind: "reportKill", id: 1, signal: "SIGTERM", elapsedMs: 1000 });
	killed.receive({ fixture: "herdr", kind: "reportComplete", id: 1, code: null, signal: "SIGTERM", killed: true });
	await terminated;
	assert.ok(!killed.describe().includes('"stderr"'));
});

test("Herdr fixture distinguishes observer failure and spawn failure from missing acknowledgements", async () => {
	const observer = new HerdrObservation([reportArgs("idle")], 0);
	const failed = assert.rejects(observer.report(1), /Observer failed: AssertionError.*"invocationCount":0/);
	observer.receive({ fixture: "herdr", kind: "observer", phase: "failed", errorName: "AssertionError" });
	await failed;
	const spawn = new HerdrObservation([reportArgs("idle")], 0);
	spawn.receive({ fixture: "herdr", kind: "reportStart", id: 1, args: reportArgs("idle"), timeoutMs: 1000 });
	const rejected = assert.rejects(spawn.report(1), /Reporter subprocess error: ENOENT/);
	spawn.receive({ fixture: "herdr", kind: "reportError", id: 1, code: "ENOENT" });
	await rejected;
});
