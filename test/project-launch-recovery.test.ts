import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { captureProjectContext, type PortableContext } from "../src/project-seed.ts";
import { inspectProjectTarget, loadProjectReceipt, prepareProjectTarget, verifyProjectHostReceipt } from "../src/project-state.ts";
import { acquireStoreLock } from "../src/harness.ts";
import { type LaunchIntent, type LaunchTarget } from "../src/project-launch-protocol.ts";

function fixture(t: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "project-recovery-")));
	const cwd = join(dir, "target"); mkdirSync(cwd);
	const target: LaunchTarget = { workspaceId: randomUUID(), projectId: randomUUID(), checkoutId: randomUUID(), runnerId: randomUUID(), cwd, routeRevision: "route" };
	const options = { registryDir: join(dir, "registry") };
	const value: LaunchIntent = { version: 1, launchId: randomUUID(), requestId: randomUUID(), challenge: "a".repeat(64), issuedAt: Date.now(), expiresAt: Date.now() + 60_000, audience: "https://control.invalid/mcp", creator: { kind: "apiKey", id: randomUUID() }, selectors: { projectId: target.projectId }, target };
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return { dir, cwd, target, value, options };
}
const snapshot = (): PortableContext => ({ checkpoint: { conversationId: 1, entryId: 7 }, hash: "c".repeat(64), messages: [{ message: fauxAssistantMessage("completed snapshot"), projection: { version: 1, visibility: "assistant" } }] });

test("pre-feature explicitly configured local state is adopted without rewriting its DB or target settings", async (t) => {
	const env = fixture(t);
	mkdirSync(join(env.cwd, ".durable-chat"), { mode: 0o700 });
	mkdirSync(join(env.cwd, "private-state"), { mode: 0o700 });
	const path = join(env.cwd, "private-state/custom.sqlite");
	const config = join(env.cwd, ".durable-chat/config.yaml");
	const text = "# preserve target options\nprovider: faux\nstore: private-state/custom.sqlite\n";
	writeFileSync(config, text, { mode: 0o600 });
	const h = await Harness.open(await openNodeSqliteStorage(path), { models: createModels(), registry: createRegistry() }, context);
	await h.root(context); await h.close(context);
	const before = readFileSync(path);
	const result = await prepareProjectTarget(env.value, undefined, env.options);
	assert.equal(result.stateMode, "reused");
	assert.equal(result.storePath, path);
	assert.deepEqual(readFileSync(path), before);
	assert.equal(readFileSync(config, "utf8"), text);
	assert.equal(existsSync(join(env.cwd, ".durable-chat/store.sqlite")), false);
});

test("published seed recovery reuses its exact file/checkpoint; creator, selector and launch-ID conflicts reject", async (t) => {
	const env = fixture(t), prepared = await prepareProjectTarget(env.value, snapshot(), env.options);
	const inode = lstatSync(prepared.storePath).ino;
	// Simulate a seed published by Durable Chat before Pi 1.9. Inspect it without migrating it.
	const old = new DatabaseSync(prepared.storePath);
	try {
		old.exec("BEGIN; UPDATE documents SET kind=json_quote(kind), key_value=json_quote(key_value); UPDATE tasks SET kind=json_quote(kind); UPDATE submissions SET request_id=json_quote(request_id) WHERE request_id IS NOT NULL; UPDATE durable_schema SET version=2; COMMIT");
	} finally { old.close(); }
	const before = readFileSync(prepared.storePath);
	const db = new DatabaseSync(join(env.options.registryDir, "registry.sqlite"));
	try {
		const row = db.prepare("SELECT data FROM receipts WHERE launchId=?").get(prepared.launchId) as { data: string };
		const record = JSON.parse(row.data); record.stage = "preparing"; delete record.storeIdentity; delete record.mainId;
		db.prepare("UPDATE receipts SET data=? WHERE launchId=?").run(JSON.stringify(record), prepared.launchId);
		db.prepare("UPDATE targets SET initialized=0 WHERE physicalKey=?").run(prepared.physicalKey);
	} finally { db.close(); }
	const recovered = await prepareProjectTarget(env.value, undefined, env.options);
	assert.equal(recovered.stage, "prepared");
	assert.deepEqual(recovered.checkpoint, prepared.checkpoint);
	assert.equal(lstatSync(recovered.storePath).ino, inode);
	assert.deepEqual(verifyProjectHostReceipt(prepared.launchId, env.options), recovered);
	assert.deepEqual(readFileSync(prepared.storePath), before);
	for (const changed of [{ ...env.value, creator: { kind: "apiKey", id: randomUUID() } }, { ...env.value, requestId: randomUUID() }, { ...env.value, target: { ...env.target, routeRevision: "other" } }]) await assert.rejects(prepareProjectTarget(changed as LaunchIntent, undefined, env.options), /conflicts/);
});

test("concurrent first use admits one physical seed; identical retries expose preparing rather than seed twice", async (t) => {
	const env = fixture(t);
	const first = prepareProjectTarget(env.value, snapshot(), env.options);
	const repeated = prepareProjectTarget(env.value, snapshot(), env.options);
	const [a, b] = await Promise.all([first, repeated]);
	assert.equal(a.launchId, b.launchId);
	assert.ok(["preparing", "prepared"].includes(b.stage));
	assert.equal(loadProjectReceipt(a.launchId, env.options).stage, "prepared");
	assert.equal(inspectProjectTarget(env.target, env.options).mainId, a.mainId);
});

test("incompatible document versions and stale completed cutoffs fail before opening auth/model/runtime", async (t) => {
	const env = fixture(t);
	const h = await Harness.open(await openNodeSqliteStorage(join(env.dir, "source.sqlite")), { models: createModels(), registry: createRegistry() }, context);
	try {
		const root = await h.root(context);
		await root.commit((tx) => tx.appendEntry(root.id, { kind: "pi.assistant", model: [fauxAssistantMessage("old completed")] }), context);
		await root.commit((tx) => tx.appendEntry(root.id, { kind: "pi.reset", head: "self" }), context);
		await assert.rejects(captureProjectContext({ harness: h, root, context }), /completed|current/);
	} finally { await h.close(context); }
	const prepared = await prepareProjectTarget(env.value, snapshot(), env.options);
	const db = new DatabaseSync(prepared.storePath);
	try { db.prepare("UPDATE document_revisions SET version=999 WHERE document_id IN (SELECT id FROM documents WHERE kind=?)").run("pi.live"); }
	finally { db.close(); }
	assert.throws(() => inspectProjectTarget(env.target, env.options), /newer|corrupt/);
});

test("kernel lease excludes a separate temporary process, including the legacy PID creation window", { timeout: 10_000 }, async (t) => {
	const env = fixture(t), store = join(env.dir, "lease.sqlite");
	const module = new URL("../src/harness.ts", import.meta.url).href;
	const child = spawn(process.execPath, ["--input-type=module", "-e", `import {acquireStoreLock} from ${JSON.stringify(module)};const close=acquireStoreLock(${JSON.stringify(store)});process.stdout.write('ready\\n');process.stdin.once('data',()=>{close();process.exit(0)});`], { stdio: ["pipe", "pipe", "pipe"] });
	t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
	await once(child.stdout, "data");
	assert.throws(() => acquireStoreLock(store), /already open/);
	const stopped = once(child, "exit"); child.stdin.end("release"); await stopped;
	const release = acquireStoreLock(store); release();
	assert.equal(existsSync(store), false);
	assert.equal(existsSync(`${store}.lock`), false);
	writeFileSync(`${store}.lock`, "{", { mode: 0o600 });
	assert.throws(() => acquireStoreLock(store), /ambiguous/);
	assert.equal(readFileSync(`${store}.lock`, "utf8"), "{");
});

test("interruption immediately before or after exclusive publication resumes only the recorded private seed", async (t) => {
	for (const published of [false, true]) {
		const env = fixture(t), receipt = await prepareProjectTarget(env.value, snapshot(), env.options);
		const inode = lstatSync(receipt.storePath).ino;
		// Restore the exact closed-seed publication window, before the later read-only compatibility probe.
		for (const suffix of ["-wal", "-shm"]) rmSync(`${receipt.storePath}${suffix}`, { force: true });
		const stage = mkdtempSync(join(env.cwd, ".durable-chat/.project-seed-"));
		const stagingPath = join(stage, "store.sqlite");
		if (published) linkSync(receipt.storePath, stagingPath); else renameSync(receipt.storePath, stagingPath);
		const db = new DatabaseSync(join(env.options.registryDir, "registry.sqlite"));
		try {
			const row = db.prepare("SELECT data FROM receipts WHERE launchId=?").get(receipt.launchId) as { data: string };
			const data = JSON.parse(row.data); data.stage = "preparing"; data.stagingPath = stagingPath; delete data.storeIdentity; delete data.mainId;
			db.prepare("UPDATE receipts SET data=? WHERE launchId=?").run(JSON.stringify(data), receipt.launchId);
			db.prepare("UPDATE targets SET initialized=0 WHERE physicalKey=?").run(receipt.physicalKey);
		} finally { db.close(); }
		const recovered = await prepareProjectTarget(env.value, undefined, env.options);
		assert.equal(recovered.stage, "prepared");
		assert.equal(lstatSync(recovered.storePath).ino, inode);
		assert.equal(lstatSync(recovered.storePath).nlink, 1);
		assert.equal(existsSync(stage), false);
		assert.deepEqual(recovered.checkpoint, receipt.checkpoint);
	}
});

test("a valid but unrelated published database cannot satisfy a preparing receipt", async (t) => {
	const env = fixture(t), receipt = await prepareProjectTarget(env.value, snapshot(), env.options);
	const store = new DatabaseSync(receipt.storePath);
	try {
		store.prepare("UPDATE document_revisions SET content=json_set(content,'$.launchId',?) WHERE document_id IN (SELECT id FROM documents WHERE kind=?)").run(randomUUID(), "durable-chat.project-binding");
	} finally { store.close(); }
	const db = new DatabaseSync(join(env.options.registryDir, "registry.sqlite"));
	try {
		const row = db.prepare("SELECT data FROM receipts WHERE launchId=?").get(receipt.launchId) as { data: string };
		const data = JSON.parse(row.data); data.stage = "preparing";
		db.prepare("UPDATE receipts SET data=? WHERE launchId=?").run(JSON.stringify(data), receipt.launchId);
	} finally { db.close(); }
	const bytes = readFileSync(receipt.storePath);
	await assert.rejects(prepareProjectTarget(env.value, undefined, env.options), /conflicts/);
	assert.deepEqual(readFileSync(receipt.storePath), bytes);
	assert.equal(loadProjectReceipt(receipt.launchId, env.options).stage, "preparing");
});
