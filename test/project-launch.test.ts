import { createConnection } from "node:net";
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, createRegistry, defineDoc, defineExtension, defineTask, Harness, InboxDoc, LiveDoc, ProviderDoc } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { AppRuntime } from "../src/harness.ts";
import { acquireStoreLock, openRuntime } from "../src/harness.ts";
import { ProjectLaunchSource } from "../src/project-source.ts";
import { captureProjectContext, writeProjectSeed } from "../src/project-seed.ts";
import { PROJECT_SEED_ENTRY } from "../src/project-seed-entry.ts";
import { AGENT_MESSAGE_KIND, agentMessageInput, mainReadEntry } from "../src/main-agent.ts";
import { entryUpdates, ownerAddress, readFrames } from "../src/acp.ts";
import { assertManagedStoreAvailable, inspectProjectTarget, loadProjectReceipt, mainIdForStore, prepareProjectTarget, verifyProjectHostReceipt } from "../src/project-state.ts";
import { audienceOf, canonical, intentDigest, parseIntent, parseLaunchRequest, ProjectLaunchError, PROJECT_LAUNCH_META, type LaunchIntent, type LaunchTarget } from "../src/project-launch-protocol.ts";
import { callProjectLaunch } from "../src/project-launch-mcp.ts";
import { projectHostEnvironment } from "../src/project-host.ts";
import { acquireFileMutex } from "../src/project-launch-lock.ts";
import { createReminderInCommit, PendingReminders, ReminderTask } from "../src/reminders.ts";
import { JobTask, JobLink } from "../src/tasks.ts";
import { createJobInCommit } from "../src/jobs.ts";

const audience = "https://control.example.invalid/mcp";
function workspace(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "project-launch-"));
	const cwd = join(dir, "project"); mkdirSync(cwd);
	const options = { registryDir: join(dir, "registry") };
	const target: LaunchTarget = { workspaceId: randomUUID(), projectId: randomUUID(), checkoutId: randomUUID(), runnerId: randomUUID(), cwd, routeRevision: "route-1" };
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return { dir, cwd, options, target };
}
function intent(target: LaunchTarget, source?: { mainId: string; runtimeId: string }): LaunchIntent {
	return { version: 1, launchId: randomUUID(), requestId: randomUUID(), challenge: "a".repeat(64), issuedAt: Date.now(), expiresAt: Date.now() + 60_000, audience, creator: { kind: "apiKey", id: randomUUID() }, selectors: { projectId: target.projectId }, target, ...(source ? { source } : {}) };
}
async function sourceFixture(t: TestContext, dir: string) {
	const registry = createRegistry();
	let effects = 1;
	const Danger = defineTask({ name: "test.pending-effect", version: 1, initial: () => ({ phase: "run" }), phases: { run: async () => { effects++; throw new Error("Inherited task executed"); } }, abort: async () => {} });
	registry.install(defineExtension({ name: "test.pending", tasks: [Danger, ReminderTask, JobTask] }));
	const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "source.sqlite")), { models: createModels(), registry }, context);
	const root = await harness.root(context);
	const origin = { system: "substrate" as const, workspaceId: randomUUID(), projectId: randomUUID(), runnerId: randomUUID(), grantId: randomUUID(), principalKind: "chat" as const, principalId: randomUUID() };
	const privateDoc = defineDoc({ kind: "test.private-auth", version: 1, scope: "session", initial: () => ({ secret: "PRIVATE-CONFIG-NEVER-CLONE" }), checkpointWhen: () => true });
	await root.commit(async (tx) => {
		await tx.doc(privateDoc);
		// Persist genuine pending job/reminder records, but never resume this fixture's harness.
		await createReminderInCommit(tx, { at: Date.now() + 86_400_000, message: "never copy this reminder" });
		await createJobInCommit(tx, "never copy this source job", { provider: "faux", modelId: "fixture-unavailable" }, [], dir, { maxTurns: 2, thinkingLevel: "off" });
		await tx.appendEntry(root.id, { kind: "pi.compaction", head: "self", model: [{ role: "user", content: "INTERNAL-COMPACTION-SUMMARY", timestamp: 1 }] });
		await tx.appendEntry(root.id, { kind: "pi.system", model: [{ role: "system", content: "SOURCE-SYSTEM-AND-TOOLS", timestamp: 2 }] as never });
		await tx.appendEntry(root.id, { kind: "pi.user", model: [{ role: "user", content: "public human context", timestamp: 3 }] });
		await tx.appendEntry(root.id, { kind: "pi.assistant", model: [fauxAssistantMessage(fauxToolCall("get_tool", { name: "read" }, { id: "history-call" }), { stopReason: "toolUse" })] });
		await tx.appendEntry(root.id, { kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "history-call", toolName: "get_tool", content: [{ type: "text", text: '{"addedToolNames":["read"],"uncertainty":"retained"}' }], isError: false, timestamp: 4 }] });
		await tx.appendEntry(root.id, { kind: AGENT_MESSAGE_KIND, data: { origin, requestId: "old-agent-receipt" }, model: [{ role: "user", content: agentMessageInput(origin, "public owner context"), timestamp: 5 }] });
		await tx.appendEntry(root.id, { kind: "pi.assistant", model: [fauxAssistantMessage("completed source answer")] });
		await tx.createTask(Danger, {}, { ownership: { kind: "conversation" }, conversationId: root.id, background: true });
		await tx.appendEntry(root.id, { kind: "pi.assistant", model: [fauxAssistantMessage(fauxToolCall("create_runner_main_launch", { projectId: randomUUID() }, { id: "CURRENT-PENDING-LAUNCH" }), { stopReason: "toolUse" })] });
	}, context);
	t.after(() => harness.close(context));
	const runtime = { harness, root, context } as AppRuntime;
	return { harness, root, runtime, privateDoc, effects: () => effects };
}

test("wire is closed, canonical and time/audience bounded", () => {
	const target = { workspaceId: randomUUID(), projectId: randomUUID(), checkoutId: randomUUID(), runnerId: randomUUID(), cwd: "/tmp/project", routeRevision: "one" };
	const value = intent(target);
	assert.deepEqual(parseIntent(value), value);
	assert.equal(canonical({ z: 1, a: { d: 2, b: 1 } }), '{"a":{"b":1,"d":2},"z":1}');
	assert.throws(() => parseLaunchRequest({ projectId: target.projectId, cwd: "/tmp/escape" }), ProjectLaunchError);
	assert.throws(() => parseIntent({ ...value, expiresAt: value.issuedAt - 1 }), /expired/);
	assert.throws(() => parseIntent({ ...value, creator: { kind: "chat", id: "one", jobAttempt: 1 } }), /Invalid/);
	assert.throws(() => audienceOf("https://user:secret@control.invalid/mcp"), /supported/);
	assert.throws(() => audienceOf("https://control.invalid/mcp?token=secret"), /supported/);
});

test("safe seed imports completed context/projections but zero inherited executable state or bindings", async (t) => {
	const env = workspace(t), source = await sourceFixture(t, env.dir);
	const snapshot = await captureProjectContext(source.runtime);
	const serialized = JSON.stringify(snapshot);
	assert.ok(serialized.includes("completed source answer"));
	assert.ok(serialized.includes("addedToolNames"));
	assert.ok(serialized.includes("uncertainty"));
	assert.ok(!serialized.includes("CURRENT-PENDING-LAUNCH"));
	assert.ok(!serialized.includes("SOURCE-SYSTEM-AND-TOOLS"));
	assert.ok(!serialized.includes("PRIVATE-CONFIG-NEVER-CLONE"));
	const file = join(env.dir, "seed.sqlite");
	const importing = writeProjectSeed(file, snapshot, { target: env.target, launchId: randomUUID(), intentHash: "b".repeat(64) });
	assert.equal(lstatSync(file).mode & 0o077, 0, "SQLite must inherit private WAL/SHM modes before its first open");
	await importing;
	const target = await Harness.open(await openNodeSqliteStorage(file), { models: createModels(), registry: createRegistry() }, context);
	t.after(() => target.close(context));
	const root = await target.root(context);
	const entries = (await root.entries({ order: "ascending" }, 100, undefined, context)).items;
	const publicRead = entries.flatMap(mainReadEntry);
	assert.ok(publicRead.some((m) => m.role === "human" && m.text.includes("public human")));
	assert.ok(publicRead.some((m) => m.role === "agent" && m.text === "public owner context"));
	assert.ok(publicRead.some((m) => m.role === "assistant" && m.text.includes("completed source")));
	assert.ok(!JSON.stringify(publicRead).includes("INTERNAL-COMPACTION"));
	const ids = new Map<string, string>();
	const publicEvents = entries.flatMap((e) => entryUpdates(e, ids));
	assert.ok(!JSON.stringify(publicEvents).includes("INTERNAL-COMPACTION-SUMMARY"));
	const call = publicEvents.find((event) => event.sessionUpdate === "tool_call");
	assert.ok(call);
	const completion = publicEvents.find((event) => event.sessionUpdate === "tool_call_update" && event.toolCallId === call.toolCallId);
	assert.equal(completion?.status, "completed");
	assert.equal(completion?.content, undefined, "internal imported result content remains private while completion linkage survives");
	assert.ok((await source.harness.inspect(context)).tasks.some((task) => task.record.kind === JobTask.definition.name));
	assert.ok((await source.harness.inspect(context)).tasks.some((task) => task.record.kind === ReminderTask.definition.name));
	assert.equal((await target.inspect(context)).tasks.length, 0);
	assert.equal(await target.snapshot(PendingReminders, context), undefined);
	assert.equal(await target.snapshot(source.privateDoc, context), undefined);
	assert.notEqual((await target.snapshot(ProviderDoc, root.id, context))?.sessionId, (await source.harness.snapshot(ProviderDoc, source.root.id, context))?.sessionId);
	assert.deepEqual(await target.snapshot(LiveDoc, root.id, context), {});
	assert.equal((await target.snapshot(InboxDoc, root.id, context))?.items?.length ?? 0, 0);
	assert.equal((await target.snapshot(AgentDoc, root.id, context))?.cwd, undefined);
	assert.equal(source.effects(), 1);
	assert.ok(entries.some((entry) => entry.kind === PROJECT_SEED_ENTRY));
});

test("source intent rejects mutations/replacement and never uses a reusable runtime bearer", async (t) => {
	const env = workspace(t), source = await sourceFixture(t, env.dir);
	const local = new ProjectLaunchSource(() => source.runtime, env.options);
	const identity = { mainId: mainIdForStore(join(env.dir, "source.sqlite")), runtimeId: randomUUID() };
	local.bind(identity.mainId, identity.runtimeId);
	const value = intent(env.target, identity);
	const request = { ...value.selectors, requestId: value.requestId };
	const proof = await local.authorize(value, request, audience);
	await assert.rejects(local.authorize(value, request, "https://evil.invalid/mcp"), /consent/);
	for (const changed of [{ ...value, requestId: randomUUID() }, { ...value, creator: { kind: "apiKey", id: randomUUID() } }, { ...value, challenge: "b".repeat(64) }, { ...value, target: { ...value.target, routeRevision: "changed" } }]) await assert.rejects(local.execute(changed, proof), /consent/);
	await assert.rejects(local.execute(value, { ...proof, checkpoint: { ...proof.checkpoint, entryId: proof.checkpoint.entryId + 1 } }), /consent/);
	assert.equal(existsSync(join(env.cwd, ".durable-chat/store.sqlite")), false);
	local.bind(identity.mainId, randomUUID());
	await assert.rejects(local.execute(value, proof), /consent/);
});

test("two-leg MCP proof stays private, retries reuse target, and echo errors cannot leak it", async (t) => {
	const env = workspace(t), source = await sourceFixture(t, env.dir);
	const local = new ProjectLaunchSource(() => source.runtime, env.options);
	const identity = { mainId: mainIdForStore(join(env.dir, "source.sqlite")), runtimeId: randomUUID() };
	local.bind(identity.mainId, identity.runtimeId);
	const value = intent(env.target, identity);
	let capability = "", commits = 0;
	const client = {
		callTool: async () => { throw new Error("unexpected unbound call"); },
		request: async (_method: string, input: any) => {
			const meta = input._meta[PROJECT_LAUNCH_META];
			if (meta.phase === "prepare") return { content: [{ type: "text", text: JSON.stringify({ success: true, data: { status: "awaitingSourceProof", intent: value } }) }] };
			commits++; capability = meta.proof.capability;
			const receipt = await local.execute(meta.intent, meta.proof);
			return { content: [{ type: "text", text: JSON.stringify({ success: true, data: { id: receipt.launchId, status: "accepted", requestId: receipt.requestId, projectId: receipt.target.projectId, checkoutId: receipt.target.checkoutId, runnerId: receipt.target.runnerId } }) }] };
		},
	};
	const args = { ...value.selectors, requestId: value.requestId };
	const first = await callProjectLaunch(client as never, args, local, audience, 1000);
	assert.equal(first.isError, undefined);
	assert.ok(capability.length > 0 && !JSON.stringify(first).includes(capability));
	const receipt = loadProjectReceipt(value.launchId, env.options);
	assert.equal(receipt.stateMode, "forked");
	assert.equal(receipt.stage, "prepared");
	const inode = lstatSync(receipt.storePath).ino;
	const repeated = await callProjectLaunch(client as never, args, local, audience, 1000);
	assert.equal(repeated.isError, undefined);
	assert.equal(lstatSync(receipt.storePath).ino, inode);
	assert.equal(commits, 2);
	assert.deepEqual(verifyProjectHostReceipt(value.launchId, env.options), receipt);
	assert.match(readFileSync(join(env.cwd, ".durable-chat/config.yaml"), "utf8"), /store:/);
	const echo = { ...client, request: async (_method: string, input: any) => {
		if (input._meta[PROJECT_LAUNCH_META].phase === "prepare") return client.request(_method, input);
		throw new Error(`echo private metadata ${input._meta[PROJECT_LAUNCH_META].proof.capability}`);
	} };
	const failed = await callProjectLaunch(echo as never, args, local, audience, 1000);
	assert.equal(failed.isError, true);
	assert.ok(!JSON.stringify(failed).includes(capability));
	const unbound = { callTool: async () => ({ content: [{ type: "text", text: JSON.stringify({ success: true, data: { status: "awaitingSourceProof", intent: value } }) }] }) };
	const opaque = await callProjectLaunch(unbound as never, args, local, undefined, 1000);
	assert.ok(JSON.stringify(opaque).includes("projectLaunchUnsupported"));
});

test("existing local state is adopted; shared, foreign, missing-known and corrupt state are not reseeded", async (t) => {
	const env = workspace(t), source = await sourceFixture(t, env.dir);
	const snapshot = await captureProjectContext(source.runtime);
	const value = intent(env.target);
	const fresh = await prepareProjectTarget(value, snapshot, env.options);
	const before = readFileSync(fresh.storePath);
	const reused = await prepareProjectTarget(intent(env.target), undefined, env.options);
	assert.equal(reused.stateMode, "reused");
	assert.deepEqual(readFileSync(fresh.storePath), before);
	assert.throws(() => inspectProjectTarget({ ...env.target, projectId: randomUUID() }, env.options), /conflicts/);
	const renamed = `${fresh.storePath}.retained`; renameSync(fresh.storePath, renamed);
	assert.throws(() => inspectProjectTarget(env.target, env.options), /missing/);
	assert.throws(() => assertManagedStoreAvailable(fresh.storePath, env.options), /missing/);
	renameSync(renamed, fresh.storePath);
	writeFileSync(fresh.storePath, "bad sqlite", { mode: 0o600 });
	assert.throws(() => inspectProjectTarget(env.target, env.options), /corrupt|newer/);
	const other = workspace(t);
	mkdirSync(join(other.cwd, ".durable-chat"), { mode: 0o700 });
	writeFileSync(join(other.cwd, ".durable-chat/config.yaml"), "store: /tmp/shared.sqlite\n");
	assert.throws(() => inspectProjectTarget(other.target, other.options), /shared/);
});

test("permanent leases exclude contenders and malformed legacy markers are never stolen", (t) => {
	const env = workspace(t), path = join(env.dir, "owner.sqlite");
	const release = acquireFileMutex(path);
	const inode = lstatSync(path).ino;
	assert.throws(() => acquireFileMutex(path), /owner|progress/);
	release(); release();
	const second = acquireFileMutex(path); second();
	assert.equal(lstatSync(path).ino, inode);
	const store = join(env.dir, "state.sqlite");
	writeFileSync(`${store}.lock`, "");
	assert.throws(() => acquireStoreLock(store), /ambiguous/);
	assert.equal(readFileSync(`${store}.lock`, "utf8"), "");
	assert.equal(existsSync(store), false);
	rmSync(`${store}.lock`);
	const owner = acquireStoreLock(store);
	assert.throws(() => acquireStoreLock(store), /already open/);
	owner();
	const outside = join(env.dir, "outside"); mkdirSync(outside);
	symlinkSync(outside, join(env.cwd, ".durable-chat"));
	assert.throws(() => inspectProjectTarget(env.target, env.options), /unsafe/);
});

test("host environment cannot inherit tmux server selection/execution/proof variables", () => {
	const env = projectHostEnvironment({ HOME: "/safe", PATH: "/bin", TMUX: "old", TMUX_PANE: "%1", DURABLE_STORE: "source", DURABLE_CHAT_CONFIG: "source-config", SUBSTRATE_EXECUTION_TOKEN: "caller", SUBSTRATE_RUNNER_TOKEN: "runner", NODE_OPTIONS: "--require evil", DCHAT_PROJECT_PROOF: "private", OPENAI_API_KEY: "unrequested", TARGET_AUTH: "operator" }, ["TARGET_AUTH", "SUBSTRATE_EXECUTION_TOKEN", "DURABLE_STORE"]);
	assert.deepEqual(env, { HOME: "/safe", PATH: "/bin", TARGET_AUTH: "operator" });
});

test("context-only edits stay internal and edits beyond the completed cutoff revoke source consent", async (t) => {
	const env = workspace(t);
	const harness = await Harness.open(await openNodeSqliteStorage(join(env.dir, "edited-source.sqlite")), { models: createModels(), registry: createRegistry() }, context);
	t.after(() => harness.close(context));
	const root = await harness.root(context), runtime = { harness, root, context } as AppRuntime;
	const user = await root.commit((tx) => tx.appendEntry(root.id, { kind: "pi.user", model: [{ role: "user", content: "original user content", timestamp: 1 }] }), context);
	await root.commit(async (tx) => {
		await tx.appendEntry(root.id, { kind: "host.private-context-edit", edits: [{ target: user.id, action: "replace", messages: [{ role: "user", content: "private replacement", timestamp: 2 }] }] });
		await tx.appendEntry(root.id, { kind: "pi.assistant", model: [fauxAssistantMessage("completed edited context")] });
	}, context);
	const snapshot = await captureProjectContext(runtime);
	assert.ok(!JSON.stringify(snapshot).includes("original user content"));
	assert.equal(snapshot.messages.find(({ message }) => JSON.stringify(message).includes("private replacement"))?.projection.visibility, "internal");
	const sourceEvents = (await root.entries({ order: "ascending" }, 100, undefined, context)).items.flatMap((entry) => entryUpdates(entry, new Map()));
	assert.ok(!JSON.stringify(sourceEvents).includes("private replacement"));
	const imported = join(env.dir, "edited-seed.sqlite");
	await writeProjectSeed(imported, snapshot, { target: env.target, launchId: randomUUID(), intentHash: "a".repeat(64) });
	const seeded = await Harness.open(await openNodeSqliteStorage(imported), { models: createModels(), registry: createRegistry() }, context);
	try {
		const targetRoot = await seeded.root(context);
		assert.ok(JSON.stringify(await targetRoot.context(context)).includes("private replacement"));
		const events = (await targetRoot.entries({ order: "ascending" }, 100, undefined, context)).items.flatMap((entry) => entryUpdates(entry, new Map()));
		assert.ok(!JSON.stringify(events).includes("private replacement"), "internal source context must not become a public ACP user chunk after import");
		assert.ok(JSON.stringify(events).includes("completed edited context"));
	} finally { await seeded.close(context); }
	// Exercise actual owner/socket history replay, not just the projection helper.
	const ipc = mkdtempSync("/tmp/dc-"), config = join(env.dir, "offline.yaml");
	writeFileSync(config, "provider: faux\ncodemode: false\nmcp:\n  enabled: false\n");
	const oldIpc = process.env.DCHAT_IPC_DIR;
	process.env.DCHAT_IPC_DIR = ipc;
	let owner: AppRuntime | undefined;
	try {
		owner = await openRuntime({ cwd: env.cwd, storePath: imported, configPath: config, withMcp: false });
		assert.equal(owner.acpError, undefined);
		const socket = createConnection(ownerAddress(imported)), observed: unknown[] = [];
		const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
		let next = 0;
		readFrames(socket, (message: any) => {
			if (message.method === "session/update") observed.push(message.params.update);
			if (message.id !== undefined) {
				const waiter = pending.get(message.id); pending.delete(message.id);
				if (message.error) waiter?.reject(new Error(message.error.message)); else waiter?.resolve(message.result);
			}
		}, (error) => { for (const waiter of pending.values()) waiter.reject(error); });
		const request = (method: string, params: unknown) => new Promise<any>((resolve, reject) => {
			const id = ++next; pending.set(id, { resolve, reject });
			socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
		});
		try {
			await request("initialize", { protocolVersion: 1, clientCapabilities: {} });
			await request("session/load", { sessionId: mainIdForStore(imported), cwd: env.cwd, mcpServers: [] });
			assert.ok(JSON.stringify(observed).includes("completed edited context"));
			assert.ok(!JSON.stringify(observed).includes("private replacement"));
		} finally { socket.destroy(); }
	} finally {
		try { await owner?.close(); }
		finally {
			if (oldIpc === undefined) delete process.env.DCHAT_IPC_DIR; else process.env.DCHAT_IPC_DIR = oldIpc;
			rmSync(ipc, { recursive: true, force: true });
		}
	}

	const source = new ProjectLaunchSource(() => runtime, env.options);
	const identity = { mainId: mainIdForStore(join(env.dir, "edited-source.sqlite")), runtimeId: randomUUID() };
	source.bind(identity.mainId, identity.runtimeId);
	const value = intent(env.target, identity);
	const proof = await source.authorize(value, { ...value.selectors, requestId: value.requestId }, audience);
	await root.commit((tx) => tx.appendEntry(root.id, { kind: "host.redact", edits: [{ target: user.id, action: "omit" }] }), context);
	await assert.rejects(source.execute(value, proof), /consent/);
	assert.equal(existsSync(join(env.cwd, ".durable-chat/store.sqlite")), false);
});
