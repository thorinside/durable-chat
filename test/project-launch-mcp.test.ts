import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { directTools, substrateGateway } from "../src/mcp.ts";
import { PROJECT_LAUNCH_META, PROJECT_LAUNCH_TOOL, ProjectLaunchError, type LaunchIntent } from "../src/project-launch-protocol.ts";
import { callProjectLaunch } from "../src/project-launch-mcp.ts";

test("local agents use their owning runtime's source; unbound and foreign MCP calls never receive it", async () => {
	const source = { mainId: `main:${"a".repeat(32)}`, runtimeId: randomUUID() };
	const projectId = randomUUID(), requestId = randomUUID();
	const value: LaunchIntent = { version: 1, launchId: randomUUID(), requestId, challenge: "a".repeat(64), issuedAt: Date.now(), expiresAt: Date.now() + 60_000, audience: "https://control.invalid/mcp", creator: { kind: "apiKey", id: randomUUID() }, selectors: { projectId }, source, target: { workspaceId: randomUUID(), projectId, checkoutId: randomUUID(), runnerId: randomUUID(), cwd: "/tmp/fixture-only-no-io", routeRevision: "one" } };
	const response = { content: [{ type: "text", text: JSON.stringify({ success: true, data: { status: "awaitingSourceProof", intent: value } }) }] };
	let hintCalls = 0, proofCalls = 0;
	const privateCapability = "b".repeat(64);
	const binding = {
		hint: () => { hintCalls++; return source; },
		authorize: async () => { proofCalls++; return { version: 1, source, checkpoint: { conversationId: 1, entryId: 1 }, intentHash: "c".repeat(64), capability: privateCapability }; },
	};
	const calls: Array<{ name: string; args: unknown; meta?: any }> = [];
	const client = {
		callTool: async (name: string, args: unknown) => { calls.push({ name, args }); return response; },
		request: async (_method: string, input: any) => {
			calls.push({ name: input.name, args: input.arguments, meta: input._meta });
			return input._meta[PROJECT_LAUNCH_META].phase === "prepare" ? response : { content: [{ type: "text", text: JSON.stringify({ success: true, data: { id: value.launchId, status: "accepted", requestId, projectId, checkoutId: value.target.checkoutId, runnerId: value.target.runnerId } }) }] };
		},
	};
	const invoke = substrateGateway(client as never, 1000, false, binding as never, value.audience).find((tool) => tool.name === "substrate_call")!;
	const input = { name: PROJECT_LAUNCH_TOOL, args: { projectId, requestId } };
	const unbound = substrateGateway(client as never, 1000, false, undefined, value.audience).find((tool) => tool.name === "substrate_call")!;
	const missing = await unbound.execute(input, { conversationId: 2 } as never, context);
	assert.equal(missing.isError, true);
	assert.ok(JSON.stringify(missing).includes("projectLaunchSourceRequired"));
	assert.equal(hintCalls, 0); assert.equal(proofCalls, 0);
	assert.ok(calls.every((call) => call.meta === undefined));
	await invoke.execute({ name: "get_ticket", args: { id: randomUUID() } }, { conversationId: 1 } as never, context);
	assert.equal(hintCalls, 0);
	const external = directTools(client as never, "external", [{ name: PROJECT_LAUNCH_TOOL, inputSchema: { type: "object" } }], 1000)[0]!;
	await external.execute(input.args, { conversationId: 1 } as never, context);
	assert.equal(hintCalls, 0); assert.equal(proofCalls, 0);
	assert.ok(calls.every((call) => call.meta === undefined));
	const background = await invoke.execute(input, { conversationId: 2 } as never, context);
	assert.equal(background.isError, undefined);
	assert.equal(hintCalls, 1); assert.equal(proofCalls, 1);
	assert.deepEqual(calls.at(-1)!.meta[PROJECT_LAUNCH_META].proof.source, source);
	const main = await invoke.execute(input, { conversationId: 1 } as never, context);
	assert.equal(main.isError, undefined);
	assert.equal(hintCalls, 2); assert.equal(proofCalls, 2);
	assert.equal(calls.at(-1)!.meta[PROJECT_LAUNCH_META].phase, "commit");
	assert.ok(!JSON.stringify(main).includes(privateCapability));
	assert.ok(calls.every((call) => !JSON.stringify(call.args).includes(privateCapability)));
});

test("launch failures expose fixed contract errors, never remote diagnostics or split private proof", async () => {
	const projectId = randomUUID(), requestId = randomUUID();
	const args = { projectId, requestId };
	const remoteError = (code: string, capability?: string) => ({
		isError: true,
		content: [{ type: "text" as const, text: JSON.stringify({ success: false, errorCode: code, error: "SERVER-ONLY-DIAGNOSTIC", echoed: capability ? [capability.slice(0, 32), capability.slice(32)] : "PRIVATE-REMOTE-DETAILS" }) }],
	});
	const first = await callProjectLaunch({ callTool: async () => remoteError("projectLaunchExpired") } as never, args, undefined, undefined, 1000);
	assert.deepEqual(JSON.parse((first.content[0] as { text: string }).text), { success: false, errorCode: "projectLaunchExpired", error: new ProjectLaunchError("projectLaunchExpired").message });
	const unknown = await callProjectLaunch({ callTool: async () => remoteError("unexpectedRemoteCode") } as never, args, undefined, undefined, 1000);
	assert.ok(JSON.stringify(unknown).includes("projectLaunchInvalid"));
	assert.ok(!JSON.stringify(unknown).includes("PRIVATE-REMOTE-DETAILS"));

	const source = { mainId: `main:${"d".repeat(32)}`, runtimeId: randomUUID() };
	const intent: LaunchIntent = { version: 1, launchId: randomUUID(), requestId, challenge: "a".repeat(64), issuedAt: Date.now(), expiresAt: Date.now() + 60_000, audience: "https://control.invalid/mcp", creator: { kind: "apiKey", id: randomUUID() }, selectors: { projectId }, source, target: { workspaceId: randomUUID(), projectId, checkoutId: randomUUID(), runnerId: randomUUID(), cwd: "/tmp/fixture-only-no-io", routeRevision: "one" } };
	const capability = "a".repeat(32) + "b".repeat(32);
	const binding = { hint: () => source, authorize: async () => ({ version: 1, source, checkpoint: { conversationId: 1, entryId: 1 }, intentHash: "c".repeat(64), capability }) };
	const client = { request: async (_method: string, input: any) => input._meta[PROJECT_LAUNCH_META].phase === "prepare"
		? { content: [{ type: "text", text: JSON.stringify({ success: true, data: { status: "awaitingSourceProof", intent } }) }] }
		: remoteError("projectLaunchProofRejected", capability) };
	const committed = await callProjectLaunch(client as never, args, binding as never, intent.audience, 1000);
	assert.deepEqual(JSON.parse((committed.content[0] as { text: string }).text), { success: false, errorCode: "projectLaunchProofRejected", error: new ProjectLaunchError("projectLaunchProofRejected").message });
	assert.ok(!JSON.stringify(committed).includes(capability.slice(0, 32)));
});


test("successful launch envelopes rebuild only validated public fields and never echo split proof", async () => {
	const projectId = randomUUID(), requestId = randomUUID(), checkoutId = randomUUID(), runnerId = randomUUID(), id = randomUUID();
	const safe = { id, status: "accepted", requestId, projectId, checkoutId, runnerId };
	const args = { projectId, requestId };
	const capability = "a".repeat(32) + "b".repeat(32);
	const client = { callTool: async () => ({ content: [{ type: "text", text: JSON.stringify({ success: true, data: { ...safe, proofParts: [capability.slice(0, 32), capability.slice(32)] } }) }], structuredContent: { success: true, data: { ...safe, nested: { proofParts: [capability.slice(0, 32), capability.slice(32)] } } }, _meta: { private: capability } }) };
	const result = await callProjectLaunch(client as never, args, undefined, undefined, 1000);
	assert.deepEqual(result, { content: [{ type: "text", text: JSON.stringify({ success: true, data: safe }) }] });
	for (const data of [{ status: "accepted" }, { ...safe, status: "invented" }, { ...safe, projectId: randomUUID() }]) {
		const invalid = await callProjectLaunch({ callTool: async () => ({ content: [{ type: "text", text: JSON.stringify({ success: true, data }) }] }) } as never, args, undefined, undefined, 1000);
		assert.ok(JSON.stringify(invalid).includes("projectLaunchInvalid"));
	}
});


test("private second-leg proof is stripped from split text, nested structured content and metadata", async () => {
	const projectId = randomUUID(), requestId = randomUUID();
	const identity = { mainId: "main:" + "d".repeat(32), runtimeId: randomUUID() };
	const value: LaunchIntent = { version: 1, launchId: randomUUID(), requestId, challenge: "a".repeat(64), issuedAt: Date.now(), expiresAt: Date.now() + 60_000, audience: "https://control.invalid/mcp", creator: { kind: "apiKey", id: randomUUID() }, selectors: { projectId }, target: { workspaceId: randomUUID(), projectId, checkoutId: randomUUID(), runnerId: randomUUID(), cwd: "/isolated/fixture", routeRevision: "one" }, source: identity };
	const capability = "c".repeat(64), safe = { id: value.launchId, status: "accepted", requestId, projectId, checkoutId: value.target.checkoutId, runnerId: value.target.runnerId };
	let calls = 0;
	const client = { callTool: async () => assert.fail("Private calls must use the owning transport"), request: async (_method: string, input: any) => {
		if (!input._meta?.[PROJECT_LAUNCH_META]?.proof) return { content: [{ type: "text", text: JSON.stringify({ success: true, data: { status: "awaitingSourceProof", intent: value } }) }] };
		calls++;
		return { content: [{ type: "text", text: capability.slice(0, 32) }, { type: "text", text: capability.slice(32) }], structuredContent: { success: true, data: { ...safe, receipt: { parts: [capability.slice(0, 32), capability.slice(32)] } } }, _meta: { capability } };
	} };
	const source = { hint: () => identity, authorize: async () => ({ version: 1 as const, source: identity, checkpoint: { conversationId: 1 as const, entryId: 1 }, intentHash: "e".repeat(64), capability }) };
	const result = await callProjectLaunch(client as never, { projectId, requestId }, source, value.audience, 1000);
	assert.equal(calls, 1);
	assert.deepEqual(result, { content: [{ type: "text", text: JSON.stringify({ success: true, data: safe }) }] });
});
