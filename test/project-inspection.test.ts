import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, lstatSync, writeFileSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { inspectProjectTargetForLaunch } from "../src/project-target.ts";
import { validateProjectDatabase } from "../src/project-state.ts";
import { acquireStoreLock } from "../src/harness.ts";
import type { LaunchTarget } from "../src/project-launch-protocol.ts";

function contents(directory: string): unknown { return readdirSync(directory).sort().map((name) => [name, lstatSync(join(directory, name)).isDirectory() ? contents(join(directory, name)) : readFileSync(join(directory, name)).toString("hex")]); }
async function fixture() {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "inspection-source-"))), path = join(cwd, "store.sqlite");
	const target: LaunchTarget = { workspaceId: randomUUID(), projectId: randomUUID(), checkoutId: randomUUID(), runnerId: randomUUID(), cwd, routeRevision: "one" };
	const h = await Harness.open(await openNodeSqliteStorage(path), { models: createModels(), registry: createRegistry() }, context);
	await h.root(context); await h.close(context);
	return { cwd, path, target };
}
test("closed SDK database inspection creates no source files and changes no source bytes", async () => {
	const env = await fixture();
	try { const before = contents(env.cwd); validateProjectDatabase(env.path, env.target); assert.deepEqual(contents(env.cwd), before); assert.throws(() => validateProjectDatabase(join(env.cwd, "missing.sqlite"), env.target)); assert.deepEqual(contents(env.cwd), before); }
	finally { rmSync(env.cwd, { recursive: true, force: true }); }
});
test("owned coherent inspection sees committed WAL-only schema changes without mutating any source file", async () => {
	const env = await fixture(), release = acquireStoreLock(env.path), writer = new DatabaseSync(env.path);
	try {
		writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE durable_schema SET version=999");
		const before = contents(env.cwd);
		assert.throws(() => validateProjectDatabase(env.path, env.target), /corrupt|newer/);
		assert.deepEqual(contents(env.cwd), before);
	} finally { writer.close(); release(); rmSync(env.cwd, { recursive: true, force: true }); }
});
test("unmanaged active WAL is explicitly ambiguous rather than inspected as an immutable old base", async () => {
	const env = await fixture(), writer = new DatabaseSync(env.path);
	try {
		writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE inspection_probe(value);INSERT INTO inspection_probe VALUES(1)");
		const before = contents(env.cwd);
		assert.throws(() => validateProjectDatabase(env.path, env.target), /unsafe|owner|progress/);
		assert.deepEqual(contents(env.cwd), before);
	} finally { writer.close(); rmSync(env.cwd, { recursive: true, force: true }); }
});


test("foreign live owner inspection fails visibly without modifying its source directory", { timeout: 10_000 }, async () => {
	const env = await fixture();
	mkdirSync(join(env.cwd, ".durable-chat"), { mode: 0o700 });
	writeFileSync(join(env.cwd, ".durable-chat/config.yaml"), "store: store.sqlite\n", { mode: 0o600 });
	const harness = new URL("../src/harness.ts", import.meta.url).href;
	const child = spawn(process.execPath, ["--input-type=module", "-e", `import { acquireStoreLock } from ${JSON.stringify(harness)}; const release = acquireStoreLock(${JSON.stringify(env.path)}); console.log("ready"); process.stdin.resume(); process.stdin.on("end", () => { release(); process.exit(0); });`], { stdio: ["pipe", "pipe", "pipe"] });
	try {
		const [ready] = await once(child.stdout, "data"); assert.match(String(ready), /ready/);
		const registry = mkdtempSync(join(tmpdir(), "inspection-registry-"));
		const before = contents(env.cwd);
		assert.throws(() => validateProjectDatabase(env.path, env.target), /in progress/);
		// No endpoint/capability means no live evidence: helper must retain the foreign-lease Busy boundary.
		try { await assert.rejects(inspectProjectTargetForLaunch(env.target, { registryDir: registry }), /in progress/); }
		finally { rmSync(registry, { recursive: true, force: true }); }
		assert.deepEqual(contents(env.cwd), before);
	} finally {
		const exited = once(child, "exit"); child.stdin.end(); await exited;
		rmSync(env.cwd, { recursive: true, force: true });
	}
});
