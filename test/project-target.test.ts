import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createConnection, createServer } from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, linkSync, symlinkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { acquireStoreLock, openRuntime } from "../src/harness.ts";
import { ownerAddress, readFrames, SHARED_MAIN } from "../src/acp.ts";
import { inspectProjectTargetForLaunch } from "../src/project-target.ts";
import { inspectProjectTarget, mainIdForStore, resolveProjectTarget, storeIdentity, validateOwnedProjectTarget } from "../src/project-state.ts";
import { parseLiveTargetEvidence, type LaunchTarget } from "../src/project-launch-protocol.ts";

function fixture(t: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "project-target-"))), cwd = join(dir, "project");
	// Keep IPC independent of macOS's long TMPDIR; store/config paths stay realistic.
	const ipc = mkdtempSync("/tmp/dc-");
	for (const path of [cwd, ipc, join(cwd, ".durable-chat"), join(cwd, "state")]) mkdirSync(path, { recursive: true, mode: 0o700 });
	const storePath = join(cwd, "state/custom.sqlite"), config = join(cwd, ".durable-chat/config.yaml");
	writeFileSync(config, "provider: faux\ncodemode: false\nstore: state/custom.sqlite\nmcp:\n  enabled: false\n", { mode: 0o600 });
	const target: LaunchTarget = { workspaceId: randomUUID(), projectId: randomUUID(), checkoutId: randomUUID(), runnerId: randomUUID(), cwd, routeRevision: "route-one" };
	const old = process.env.DCHAT_IPC_DIR; process.env.DCHAT_IPC_DIR = ipc;
	t.after(() => { if (old === undefined) delete process.env.DCHAT_IPC_DIR; else process.env.DCHAT_IPC_DIR = old; rmSync(ipc, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); });
	return { dir, cwd, storePath, config, target, options: { registryDir: join(dir, "registry") } };
}
function contents(path: string): unknown {
	return readdirSync(path).sort().map((name) => { const file = join(path, name); return [name, lstatSync(file).isDirectory() ? contents(file) : readFileSync(file).toString("hex")]; });
}
async function database(path: string) {
	const h = await Harness.open(await openNodeSqliteStorage(path), { models: createModels(), registry: createRegistry() }, context);
	await h.root(context); await h.close(context);
}
function connect(endpoint: string) {
	const socket = createConnection(endpoint), pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>(); let id = 0;
	readFrames(socket, (frame) => { const p = pending.get(Number(frame.id)); pending.delete(Number(frame.id)); if (frame.error) p?.reject(new Error("Rejected")); else p?.resolve(frame.result); }, (error) => { for (const p of pending.values()) p.reject(error); });
	return { socket, request: (method: string, params: unknown) => new Promise<any>((resolve, reject) => { const next = ++id; pending.set(next, { resolve, reject }); socket.write(JSON.stringify({ jsonrpc: "2.0", id: next, method, params }) + "\n"); }) };
}

test("real custom-store owner and CLI return only read-only live evidence; replacement and unsafe selection fail", { timeout: 15_000 }, async (t) => {
	const env = fixture(t), alias = join(env.dir, "project-alias"); symlinkSync(env.cwd, alias);
	const runtime = await openRuntime({ cwd: alias, storePath: env.storePath, withMcp: false });
	try {
		assert.ok(Buffer.byteLength(ownerAddress(env.storePath)) < 104, "fixture socket path must fit Darwin sun_path including its NUL terminator");
		assert.equal(runtime.acpError, undefined);
		const before = contents(env.cwd), owner = runtime.projectLaunch.hint()!;
		// Same-process owner validation and a separate CLI both bypass the disk-only validator.
		const evidence = await inspectProjectTargetForLaunch(env.target, env.options);
		assert.equal(evidence.state, "live");
		assert.deepEqual(parseLiveTargetEvidence(evidence), { ...resolveProjectTarget(env.target), version: 2, state: "live", storeIdentity: storeIdentity(env.storePath), ...owner, observedAt: (evidence as any).observedAt, readiness: "ready" });
		assert.deepEqual(contents(env.cwd), before);
		assert.equal(lstatSync(env.options.registryDir, { throwIfNoEntry: false }), undefined, "live observation creates no adoption registry/receipt");
		const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
		// Spawn asynchronously: the parent must continue serving this temporary owner's socket.
		const child = spawn(process.execPath, [cli, "project", "inspect"], { cwd: env.cwd, env: { PATH: process.env.PATH, HOME: env.dir, DCHAT_IPC_DIR: process.env.DCHAT_IPC_DIR, DURABLE_STORE: join(env.dir, "never-open-global.sqlite"), DURABLE_CHAT_CONFIG: join(env.dir, "never-read-global.yaml") }, stdio: ["pipe", "pipe", "pipe"] });
		let output = "", errors = ""; child.stdout.on("data", (v) => { output += v; }); child.stderr.on("data", (v) => { errors += v; });
		child.stdin.end(JSON.stringify(env.target));
		const code = await new Promise((resolve) => child.once("exit", resolve)); assert.equal(code, 0, errors);
		assert.equal(JSON.parse(output).runtimeId, owner.runtimeId); assert.deepEqual(contents(env.cwd), before);
		const rpc = connect(ownerAddress(env.storePath));
		try {
			await rpc.request("initialize", { protocolVersion: 1, clientCapabilities: { _meta: { [SHARED_MAIN]: { version: 1 } } } });
			const stale = await rpc.request("session/project_target_validate", { sessionId: owner.mainId, version: 1, expectedRuntimeId: randomUUID(), target: env.target });
			assert.equal(stale.errorCode, "projectLaunchConflict");
		} finally { rpc.socket.destroy(); }
		assert.throws(() => parseLiveTargetEvidence({ ...evidence, observedAt: Date.now() - 10_000 }), /expired/);
		const loaded = { ...owner, storeIdentity: storeIdentity(env.storePath) };
		assert.throws(() => validateOwnedProjectTarget(runtime, { ...loaded, runtimeId: randomUUID() }, env.target), /interrupted/);
		assert.throws(() => validateOwnedProjectTarget(runtime, { ...loaded, registeredIdentity: "foreign" }, env.target), /conflicts/);
		writeFileSync(env.config, "store: ../shared.sqlite\n"); await assert.rejects(inspectProjectTargetForLaunch(env.target, env.options), /ambiguous|shared/);
		writeFileSync(env.config, "store: state/custom.sqlite\n"); writeFileSync(join(env.cwd, ".durable-chat/config.yml"), "{}\n");
		await assert.rejects(inspectProjectTargetForLaunch(env.target, env.options), /ambiguous/);
		rmSync(join(env.cwd, ".durable-chat/config.yml"));
		await runtime.close();
		const replacementOwner = await openRuntime({ cwd: env.cwd, storePath: env.storePath, withMcp: false });
		try {
			assert.equal(replacementOwner.acpError, undefined);
			const fresh = await inspectProjectTargetForLaunch(env.target, env.options);
			assert.equal(fresh.state, "live"); assert.notEqual((fresh as any).runtimeId, owner.runtimeId);
			const replacementRpc = connect(ownerAddress(env.storePath));
			try {
				await replacementRpc.request("initialize", { protocolVersion: 1, clientCapabilities: { _meta: { [SHARED_MAIN]: { version: 1 } } } });
				assert.equal((await replacementRpc.request("session/project_target_validate", { sessionId: owner.mainId, version: 1, expectedRuntimeId: owner.runtimeId, target: env.target })).errorCode, "projectLaunchConflict");
			} finally { replacementRpc.socket.destroy(); }
		} finally { await replacementOwner.close(); }
	} finally { await runtime.close(); }
});

test("connected legacy or replacement owners never turn discovery into ready or fall back to SQLite", async (t) => {
	const env = fixture(t); await database(env.storePath);
	const runtimeId = randomUUID(); let capability = false, replacement = false, validations = 0;
	const server = createServer((socket) => {
		readFrames(socket, (frame) => {
			let result: unknown;
			if (frame.method === "initialize") result = { agentCapabilities: { _meta: { [SHARED_MAIN]: capability ? { projectTargetValidation: 1 } : {} } }, _meta: { [SHARED_MAIN]: { runtimeId } } };
			else if (frame.method === "session/list") result = { sessions: [{ sessionId: mainIdForStore(env.storePath), cwd: env.cwd, _meta: { [SHARED_MAIN]: { projectTargetValidation: 1, projectLaunch: { version: 1, runtimeId: replacement ? randomUUID() : runtimeId } } } }] };
			else { validations++; result = { ...resolveProjectTarget(env.target), version: 2, state: "live", storeIdentity: storeIdentity(env.storePath), runtimeId, observedAt: Date.now(), readiness: "ready", extraSecret: "must-not-forward" }; }
			socket.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) + "\n");
		}, () => socket.destroy());
	});
	const address = ownerAddress(env.storePath);
	assert.ok(Buffer.byteLength(address) < 104, "fixture socket path must fit Darwin sun_path including its NUL terminator");
	await new Promise<void>((resolve) => server.listen(address, resolve)); chmodSync(address, 0o600);
	try {
		const before = contents(env.cwd);
		await assert.rejects(inspectProjectTargetForLaunch(env.target, env.options), /supported/);
		capability = true; replacement = true; await assert.rejects(inspectProjectTargetForLaunch(env.target, env.options), /conflicts/);
		replacement = false; await assert.rejects(inspectProjectTargetForLaunch(env.target, env.options), /Invalid/);
		assert.equal(validations, 1); assert.deepEqual(contents(env.cwd), before);
	} finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test("ordinary hard-link owner aliases fail across processes without weakening recorded publication recovery", async (t) => {
	const env = fixture(t); await database(env.storePath);
	const protocol = spawnSync(process.execPath, [fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "project", "protocol"], { encoding: "utf8", timeout: 10_000, env: { PATH: process.env.PATH, HOME: env.dir, DURABLE_CHAT_CONFIG: join(env.dir, "never-read.yaml") } });
	assert.equal(protocol.status, 0, protocol.stderr);
	assert.deepEqual(JSON.parse(protocol.stdout), { version: 2, projectLaunch: 1, projectTargetValidation: 1, sourceProof: "ownerIntent", host: "receipt" });
	const release = acquireStoreLock(env.storePath), alias = join(env.cwd, "alias.sqlite");
	try {
		linkSync(env.storePath, alias);
		const module = new URL("../src/harness.ts", import.meta.url).href;
		const child = spawnSync(process.execPath, ["--input-type=module", "-e", `import {acquireStoreLock} from ${JSON.stringify(module)};try {const release=acquireStoreLock(${JSON.stringify(alias)});release();process.exitCode=2} catch(e) {if(!/hard links/.test(e.message))throw e}`], { encoding: "utf8", timeout: 10_000, env: { PATH: process.env.PATH, HOME: env.dir } });
		assert.equal(child.status, 0, child.stderr); assert.throws(() => acquireStoreLock(alias), /hard links/);
		assert.throws(() => inspectProjectTarget(env.target, env.options), /unsafe/);
	} finally { release(); }
});
