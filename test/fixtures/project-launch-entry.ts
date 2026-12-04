import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ToolTask } from "@earendil-works/pi-durable";
import { openRuntime, type AppRuntime } from "../../src/harness.ts";
import { jobAgentChange, jobOptionsOf } from "../../src/jobs.ts";
import { PROJECT_LAUNCH_META, PROJECT_LAUNCH_TOOL, type LaunchIntent } from "../../src/project-launch-protocol.ts";

if (process.argv[2] === "probe") {
	writeFileSync(process.argv[3]!, JSON.stringify({
		sourceLeak: Object.hasOwn(process.env, "SOURCE_ONLY_AUTH"),
		targetBound: process.env.TARGET_SEEN === "fixture-target-auth",
		forbiddenOverride: Object.hasOwn(process.env, "DURABLE_MCP_CONFIG"),
		forbiddenProof: Object.hasOwn(process.env, "DCHAT_PROJECT_PROOF"),
	}));
	const lines = createInterface({ input: process.stdin });
	lines.on("line", (line) => {
		const request = JSON.parse(line);
		if (request.id === undefined) return;
		const result = request.method === "initialize"
			? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture-probe", version: "1" } }
			: request.method === "tools/list" ? { tools: [] } : {};
		process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
	});
} else {
	const directory = process.argv[3]!;
	const cwd = join(directory, "source"), targetCwd = join(directory, "target");
	for (const path of [cwd, targetCwd]) mkdirSync(path, { recursive: true, mode: 0o700 });
	const config = join(directory, "offline.yaml");
	writeFileSync(config, "provider: faux\ncodemode: false\nmcp:\n  enabled: true\n");
	let runtime: AppRuntime | undefined;
	let intent: LaunchIntent | undefined;
	let commits = 0;
	let expectedCheckpoint: number | undefined;
	const capabilities: string[] = [];
	const projectId = randomUUID(), deniedProjectId = randomUUID();
	const server = createServer(async (request, response) => {
		if (request.method !== "POST") { response.writeHead(405, { allow: "POST" }).end(); return; }
		try {
			let text = "";
			for await (const chunk of request) text += String(chunk);
			const rpc = JSON.parse(text);
			if (rpc.id === undefined) { response.writeHead(202).end(); return; }
			let result: unknown;
			if (rpc.method === "initialize") result = { protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture-substrate", version: "1" } };
			else if (rpc.method === "tools/list") result = { tools: [{ name: "search_tool", inputSchema: { type: "object" } }] };
			else {
				assert.equal(rpc.method, "tools/call");
				assert.equal(rpc.params.name, PROJECT_LAUNCH_TOOL);
				const meta = rpc.params._meta?.[PROJECT_LAUNCH_META];
				if (rpc.params.arguments.projectId === deniedProjectId) {
					assert.notEqual(meta?.phase, "commit");
					result = { isError: true, content: [{ type: "text", text: JSON.stringify({ success: false, errorCode: "projectLaunchProofRejected", error: "private fixture denial" }) }] };
				} else if (meta?.phase !== "commit") {
					intent = {
						version: 1, launchId: randomUUID(), requestId: rpc.params.arguments.requestId,
						challenge: "a".repeat(64), issuedAt: Date.now(), expiresAt: Date.now() + 60_000,
						audience: endpoint, creator: { kind: "apiKey", id: "fixture-caller" }, selectors: { projectId },
						target: { workspaceId: randomUUID(), projectId, checkoutId: randomUUID(), runnerId: randomUUID(), cwd: targetCwd, routeRevision: "one" },
						...(meta?.source ? { source: meta.source } : {}),
					};
					result = { content: [{ type: "text", text: JSON.stringify({ success: true, data: { status: "awaitingSourceProof", intent } }) }] };
				} else {
					assert.ok(runtime && intent);
					assert.deepEqual(meta.intent, intent);
					assert.deepEqual(meta.proof.source, runtime.projectLaunch.hint());
					capabilities.push(meta.proof.capability);
					const receipt = await runtime.projectLaunch.execute(meta.intent, meta.proof);
					assert.equal(receipt.checkpoint?.entryId, expectedCheckpoint);
					commits++;
					result = { content: [{ type: "text", text: JSON.stringify({ success: true, data: { id: receipt.launchId, status: "accepted", requestId: receipt.requestId, projectId: receipt.target.projectId, checkoutId: receipt.target.checkoutId, runnerId: receipt.target.runnerId } }) }] };
				}
			}
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
		} catch (error) {
			response.writeHead(500).end("isolated fixture contract failed");
			process.stderr.write(`${error instanceof Error ? error.message : "fixture failed"}\n`);
		}
	});
	server.listen(0, "127.0.0.1"); await once(server, "listening");
	const address = server.address(); assert.ok(address && typeof address !== "string");
	const endpoint = `http://127.0.0.1:${address.port}/mcp`;
	async function invokeInExposedAgent(app: AppRuntime, selectedProject: string) {
		const agent = await app.harness.createConversation({ ownership: { kind: "ownerless" }, agent: jobAgentChange(app.model, app.jobExtensions, app.cwd, jobOptionsOf(app.config)) }, app.context);
		assert.notEqual(agent.id, app.root.id);
		assert.ok((await agent.agent(app.context)).tools.some((tool) => tool.name === "substrate_call"));
		const callId = randomUUID();
		const task = await agent.commit(async (tx) => {
			const assistant = await tx.appendEntry(agent.id, { kind: "pi.assistant", model: [fauxAssistantMessage(fauxToolCall("substrate_call", { name: PROJECT_LAUNCH_TOOL, args: { projectId: selectedProject, requestId: randomUUID() } }, { id: callId }), { stopReason: "toolUse" })] });
			return tx.createTask(ToolTask, { kind: "model", assistant: assistant.id, callId }, { ownership: { kind: "conversation" } });
		}, app.context);
		app.harness.resume();
		const finished = await app.harness.waitForTask(task, app.context);
		assert.equal(finished.state.outcome.status, "completed");
		const entries = (await agent.entries({ order: "ascending" }, 100, undefined, app.context)).items;
		const message = entries.flatMap((entry) => entry.model ?? []).find((message) => message.role === "toolResult" && message.toolCallId === callId);
		assert.ok(message && message.role === "toolResult");
		const text = message.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("");
		assert.ok(capabilities.every((capability) => !text.includes(capability)));
		return { message, text };
	}
	try {
		const unbound = await openRuntime({ cwd, configPath: config, storePath: join(cwd, "unbound.sqlite"), announceOwner: false, mcpServers: { substrate: { url: endpoint } } });
		try {
			const result = await invokeInExposedAgent(unbound, projectId);
			assert.equal(result.message.isError, true);
			assert.match(result.text, /projectLaunchSourceRequired/);
			assert.equal(existsSync(join(targetCwd, ".durable-chat/store.sqlite")), false);
		} finally { await unbound.close(); }
		runtime = await openRuntime({ cwd, configPath: config, storePath: join(cwd, "owner.sqlite"), mcpServers: { substrate: { url: endpoint } } });
		assert.deepEqual((await runtime.root.agent(runtime.context)).tools.map((tool) => tool.name), ["task", "fork", "reminder"]);
		const completed = await runtime.root.commit((tx) => tx.appendEntry(runtime!.root.id, { kind: "pi.assistant", model: [fauxAssistantMessage("completed OWNER context")] }), runtime.context);
		expectedCheckpoint = Number(completed.id);
		await runtime.root.commit((tx) => tx.appendEntry(runtime!.root.id, { kind: "pi.assistant", model: [fauxAssistantMessage(fauxToolCall("task", { action: "create", brief: "CURRENT-PENDING-OWNER-ROUND" }), { stopReason: "toolUse" })] }), runtime.context);
		const result = await invokeInExposedAgent(runtime, projectId);
		assert.equal(result.message.isError, false, result.text);
		assert.equal(JSON.parse(result.text).data.projectId, projectId);
		assert.equal(commits, 1);
		assert.equal(existsSync(join(targetCwd, ".durable-chat/store.sqlite")), true);
		const denied = await invokeInExposedAgent(runtime, deniedProjectId);
		assert.equal(denied.message.isError, true);
		assert.equal(commits, 1);
		assert.ok(!denied.text.includes("private fixture denial"));
		process.stdout.write("actual runtime project launch passed\n");
	} finally {
		await runtime?.close();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}
