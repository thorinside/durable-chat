import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configTemplate, resolveConfig } from "../src/config.ts";
import { jobAgentChange, jobCreateOptionsOf } from "../src/jobs.ts";

test("background defaults double to 240 tool rounds without changing Main or other guards", () => {
	const dir = mkdtempSync(join(tmpdir(), "dchat-worker-turns-"));
	const configPath = join(dir, "config.yaml");
	try {
		for (const contents of ["", configTemplate()]) {
			writeFileSync(configPath, contents);
			const config = resolveConfig({ configPath }, {});
			assert.equal(config.jobMaxTurns, 240);
			assert.equal(config.maxTurns, 60);
			assert.equal(config.retries, 1);
			assert.equal(config.autoContinue, true);

			// Tasks and context forks configure their worker with this same agent change.
			// No model request or running job is needed to inspect the actual guard value.
			const agent = jobAgentChange(
				{ provider: "faux", modelId: "faux-1" }, [], dir, jobCreateOptionsOf(config),
			);
			assert.equal(agent.maxTurns, 240);
			assert.ok(agent.maxTurns > 120, "the worker must not be clamped to the old cap");
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("explicit worker turn budgets stay exact, including values above the old default", () => {
	const dir = mkdtempSync(join(tmpdir(), "dchat-worker-turns-"));
	const configPath = join(dir, "config.yaml");
	try {
		for (const budget of [7, 120, 121, 480]) {
			writeFileSync(configPath, `jobMaxTurns: ${budget}\nmaxTurns: 9\n`);
			const config = resolveConfig({ configPath }, {});
			assert.equal(config.jobMaxTurns, budget);
			assert.equal(config.maxTurns, 9);
			assert.equal(jobAgentChange(
				{ provider: "faux", modelId: "faux-1" }, [], dir, jobCreateOptionsOf(config),
			).maxTurns, budget);
		}
		const fromEnv = resolveConfig({ configPath }, { DURABLE_JOB_MAX_TURNS: "360" });
		assert.equal(fromEnv.jobMaxTurns, 360);
		assert.equal(jobCreateOptionsOf(fromEnv).maxTurns, 360);
		assert.equal(fromEnv.maxTurns, 9);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
