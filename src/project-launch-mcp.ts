import { randomUUID } from "node:crypto";
import type { CallToolResult, McpClient } from "@earendil-works/pi-mcp";
import type { ProjectLaunchSource } from "./project-source.ts";
import { audienceOf, errorResult, isProjectLaunchCode, launchError, parseIntent, parseLaunchRequest, uuid, ProjectLaunchError, PROJECT_LAUNCH_META, PROJECT_LAUNCH_TOOL } from "./project-launch-protocol.ts";

type PublicRequest = { projectId: string; checkoutId?: string; requestId: string };
type LocalSource = Pick<ProjectLaunchSource, "hint" | "authorize">;
function envelope(result: CallToolResult): Record<string, any> | undefined {
	if (result.structuredContent && typeof result.structuredContent === "object") return result.structuredContent as Record<string, any>;
	try {
		const text = result.content.filter((block) => block.type === "text").map((block) => block.text).join("");
		const parsed = JSON.parse(text);
		return parsed && typeof parsed === "object" ? parsed : undefined;
	} catch { return undefined; }
}
function failure(error: unknown): CallToolResult { return { content: [{ type: "text", text: JSON.stringify(errorResult(error)) }], isError: true }; }
function launchToolResult(value: unknown): CallToolResult {
	if (!value || typeof value !== "object") return launchError("projectLaunchInvalid");
	const result = value as CallToolResult;
	if (!Array.isArray(result.content) || result.content.some((block) => !block || typeof block !== "object" || block.type !== "text" || typeof block.text !== "string") || (result.isError !== undefined && typeof result.isError !== "boolean") || Buffer.byteLength(JSON.stringify(result)) > 64 * 1024) return launchError("projectLaunchInvalid");
	return result;
}
function publicLaunchResult(value: unknown, request: PublicRequest, intent?: ReturnType<typeof parseIntent>): CallToolResult {
	const result = launchToolResult(value), body = envelope(result);
	if (result.isError === true || body?.success === false) {
		return failure(new ProjectLaunchError(isProjectLaunchCode(body?.errorCode) ? body.errorCode : "projectLaunchInvalid"));
	}
	const data = body?.data;
	if (body?.success !== true || !data || typeof data !== "object" || Array.isArray(data) || !["accepted", "inspecting", "dispatching", "prepared", "ready", "failed", "unknown"].includes(data.status)) return launchError("projectLaunchInvalid");
	const safe = { id: uuid(data.id), status: data.status as string, requestId: uuid(data.requestId), projectId: uuid(data.projectId), checkoutId: uuid(data.checkoutId), runnerId: uuid(data.runnerId) };
	if (safe.projectId !== request.projectId || safe.requestId !== request.requestId || (request.checkoutId && safe.checkoutId !== request.checkoutId) || (intent && (safe.id !== intent.launchId || safe.checkoutId !== intent.target.checkoutId || safe.runnerId !== intent.target.runnerId))) return launchError("projectLaunchInvalid");
	if (data.stateMode !== undefined && !["reused", "forked"].includes(data.stateMode)) return launchError("projectLaunchInvalid");
	if (data.mainId !== undefined && (typeof data.mainId !== "string" || !/^main:[0-9a-f]{32}$/.test(data.mainId))) return launchError("projectLaunchInvalid");
	if (data.errorCode !== undefined && !isProjectLaunchCode(data.errorCode)) return launchError("projectLaunchInvalid");
	if (safe.status === "ready" && (!data.mainId || !data.stateMode)) return launchError("projectLaunchInvalid");
	// Reconstruct from the public server DTO. Never forward remote text, structuredContent, metadata or receipts.
	const projected = { ...safe, ...(data.stateMode === undefined ? {} : { stateMode: data.stateMode }), ...(data.mainId === undefined ? {} : { mainId: data.mainId }), ...(data.errorCode === undefined ? {} : { errorCode: data.errorCode }) };
	return { content: [{ type: "text", text: JSON.stringify({ success: true, data: projected }) }] };
}
/** Only this operation has a private two-leg wrapper. Generic/external MCP calls never receive it. */
export async function callProjectLaunch(client: Pick<McpClient, "callTool" | "request">, raw: unknown, source: LocalSource | undefined, endpoint: string | undefined, timeoutMs: number): Promise<CallToolResult> {
	try {
		const input = parseLaunchRequest(raw);
		const args = { ...input, requestId: input.requestId ?? randomUUID() };
		const hint = source?.hint();
		let audience: string | undefined;
		if (endpoint) { try { audience = audienceOf(endpoint); } catch { /* Existing-state reuse needs no source transport proof. */ } }
		const first = launchToolResult(await (audience && hint
			? client.request<CallToolResult>("tools/call", { name: PROJECT_LAUNCH_TOOL, arguments: args, _meta: { [PROJECT_LAUNCH_META]: { version: 1, phase: "prepare", source: hint } } }, { timeoutMs })
			: client.callTool(PROJECT_LAUNCH_TOOL, args, { timeoutMs })));
		const body = envelope(first);
		if (first.isError === true || body?.success !== true || body?.data?.status !== "awaitingSourceProof") return publicLaunchResult(first, args);
		if (!audience) return launchError("projectLaunchUnsupported");
		if (!source || !hint) return launchError("projectLaunchSourceRequired");
		const intent = parseIntent(body.data.intent);
		if (body.data.id !== undefined && body.data.id !== intent.launchId) return launchError("projectLaunchInvalid");
		const proof = await source.authorize(intent, args, audience);
		const result = await client.request<CallToolResult>("tools/call", {
			name: PROJECT_LAUNCH_TOOL, arguments: args,
			_meta: { [PROJECT_LAUNCH_META]: { version: 1, phase: "commit", intent, proof } },
		}, { timeoutMs });
		return publicLaunchResult(result, args, intent);
	} catch (error) { return failure(error); }
}
