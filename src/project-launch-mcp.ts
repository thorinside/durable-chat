import { randomUUID } from "node:crypto";
import type { CallToolResult, McpClient } from "@earendil-works/pi-mcp";
import type { ProjectLaunchSource } from "./project-source.ts";
import { audienceOf, errorResult, isProjectLaunchCode, launchError, parseLaunchRequest, ProjectLaunchError, PROJECT_LAUNCH_META, PROJECT_LAUNCH_TOOL } from "./project-launch-protocol.ts";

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
	if (!Array.isArray(result.content) || result.content.some((block) => block.type !== "text" || typeof block.text !== "string") || (result.isError !== undefined && typeof result.isError !== "boolean") || Buffer.byteLength(JSON.stringify(result)) > 64 * 1024) return launchError("projectLaunchInvalid");
	return result;
}
function publicLaunchResult(value: unknown): CallToolResult {
	const result = launchToolResult(value);
	const body = envelope(result);
	if (result.isError === true || body?.success === false) {
		// Errors are a closed wire contract, not arbitrary remote prose or echoed metadata.
		return failure(new ProjectLaunchError(isProjectLaunchCode(body?.errorCode) ? body.errorCode : "projectLaunchInvalid"));
	}
	return result;
}
/** Only this operation has a private two-leg wrapper. Generic/external MCP calls never receive it. */
export async function callProjectLaunch(client: Pick<McpClient, "callTool" | "request">, raw: unknown, source: LocalSource | undefined, endpoint: string | undefined, timeoutMs: number): Promise<CallToolResult> {
	try {
		const input = parseLaunchRequest(raw);
		const args = { ...input, requestId: input.requestId ?? randomUUID() };
		const hint = source?.hint();
		let audience: string | undefined;
		if (endpoint) { try { audience = audienceOf(endpoint); } catch { /* Existing-state reuse needs no source transport proof. */ } }
		const first = publicLaunchResult(await (audience && hint
			? client.request<CallToolResult>("tools/call", { name: PROJECT_LAUNCH_TOOL, arguments: args, _meta: { [PROJECT_LAUNCH_META]: { version: 1, phase: "prepare", source: hint } } }, { timeoutMs })
			: client.callTool(PROJECT_LAUNCH_TOOL, args, { timeoutMs })));
		const body = envelope(first);
		if (body?.success !== true || body?.data?.status !== "awaitingSourceProof") return first;
		if (!audience) return launchError("projectLaunchUnsupported");
		if (!source || !hint) return launchError("projectLaunchSourceRequired");
		const proof = await source.authorize(body.data.intent, args, audience);
		const result = await client.request<CallToolResult>("tools/call", {
			name: PROJECT_LAUNCH_TOOL, arguments: args,
			_meta: { [PROJECT_LAUNCH_META]: { version: 1, phase: "commit", intent: body.data.intent, proof } },
		}, { timeoutMs });
		// Remote error/result text is untrusted: an echo must not turn a private capability into model context.
		if (JSON.stringify(result).includes(proof.capability)) return launchError("projectLaunchProofRejected");
		return publicLaunchResult(result);
	} catch (error) { return failure(error); }
}
