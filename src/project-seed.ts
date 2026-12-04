import { closeSync, openSync } from "node:fs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import type { Message } from "@earendil-works/pi-ai";
import { createRegistry, defineDoc, Harness } from "@earendil-works/pi-durable";
import type { Cursor, EntryId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { AppRuntime } from "./harness.ts";
import { selectForkSource } from "./forks.ts";
import { AGENT_MESSAGE_KIND, parseAgentOrigin } from "./main-agent.ts";
import { PROJECT_SEED_ENTRY, seedProjection, type SeedProjection } from "./project-seed-entry.ts";
import { digest, launchError, type LaunchTarget, type SourceCheckpoint } from "./project-launch-protocol.ts";

export const ProjectBinding = defineDoc<{ target?: LaunchTarget; launchId?: string; intentHash?: string }>({
	kind: "durable-chat.project-binding", version: 1, scope: "session", initial: () => ({}), checkpointWhen: () => true,
});
export type PortableContext = { checkpoint: SourceCheckpoint; messages: Array<{ message: Message; projection: SeedProjection }>; hash: string };
type SourceRuntime = Pick<AppRuntime, "harness" | "root" | "context">;
const MAX_CONTEXT_BYTES = 16 * 1024 * 1024;

/** Capture via the source OWNER's serialization line, not by opening/copying its database. */
export async function captureProjectContext(runtime: SourceRuntime): Promise<PortableContext> {
	const checkpoint = await runtime.root.commit(async (tx): Promise<SourceCheckpoint> => {
		const selected = await selectForkSource(tx, "main");
		const head = await tx.latestHeadMarker(runtime.root.id);
		// A retained old stop before a new compaction/reset marker is not the current completed context.
		if (head && head.id > selected.entryId) return launchError("projectLaunchSourceRequired");
		return { conversationId: 1, entryId: selected.entryId, ...(head ? { headId: Number(head.id) } : {}) };
	}, runtime.context).catch((error: unknown) => {
		if (error instanceof Error && error.message.startsWith("Main has no completed assistant turn")) return launchError("projectLaunchSourceRequired");
		throw error;
	});
	return readProjectContext(runtime, checkpoint);
}
export async function readProjectContext(runtime: SourceRuntime, checkpoint: SourceCheckpoint): Promise<PortableContext> {
	await runtime.root.commit(async (tx) => {
		const head = await tx.latestHeadMarker(runtime.root.id);
		if ((head ? Number(head.id) : undefined) !== checkpoint.headId) return launchError("projectLaunchProofRejected");
		let cursor: Cursor | undefined;
		do {
			const page = await tx.scanEntries({ conversationId: runtime.root.id, minEntryId: (checkpoint.entryId + 1) as EntryId }, 100, cursor);
			if (page.items.some((entry) => entry.edits?.length)) return launchError("projectLaunchProofRejected");
			cursor = page.next;
		} while (cursor !== undefined);
	}, runtime.context);
	const view = await runtime.root.context(runtime.context, { at: checkpoint.entryId as EntryId });
	const provenance = new Map<Message, SeedProjection>();
	const sourceBaselines = new Set<Message>();
	const edited = new Set(view.entries.flatMap((entry) => entry.edits?.map((edit) => edit.target) ?? []));
	for (const [index, entry] of view.entries.entries()) {
		let projection: SeedProjection = { version: 1, visibility: entry.kind === "pi.user" ? "human" : entry.kind === "pi.assistant" ? "assistant" : "internal" };
		if (entry.kind === AGENT_MESSAGE_KIND) {
			const data = entry.data as { origin?: unknown; requestId?: unknown };
			projection = { version: 1, visibility: "agent", historicalOrigin: parseAgentOrigin(data?.origin), ...(typeof data?.requestId === "string" ? { historicalRequestId: data.requestId } : {}) };
		}
		// A seed of a seed retains its original public/internal boundary, not the importing entry's kind.
		if (entry.kind === PROJECT_SEED_ENTRY) projection = seedProjection(entry)!;
		// Context-only replacements are not new public utterances by the original actor.
		if (edited.has(entry.id)) projection = { version: 1, visibility: "internal" };
		for (const message of view.contributions[index] ?? []) {
			provenance.set(message, projection);
			if (entry.kind === "pi.system") sourceBaselines.add(message);
		}
	}
	const messages = view.messages.filter((message) => message.role !== "system" && !sourceBaselines.has(message)).map((message) => ({
		message, projection: provenance.get(message) ?? { version: 1 as const, visibility: "internal" as const },
	}));
	const openCalls = new Map<string, string>();
	for (const { message } of messages) {
		if (message.role === "assistant") {
			if (openCalls.size) return launchError("projectLaunchSourceRequired");
			for (const block of message.content) if (block.type === "toolCall") {
				if (openCalls.has(block.id)) return launchError("projectLaunchSourceRequired");
				openCalls.set(block.id, block.name);
			}
		} else if (message.role === "toolResult") {
			if (openCalls.get(message.toolCallId) !== message.toolName) return launchError("projectLaunchSourceRequired");
			openCalls.delete(message.toolCallId);
		} else if (openCalls.size) return launchError("projectLaunchSourceRequired");
	}
	if (openCalls.size) return launchError("projectLaunchSourceRequired");
	if (messages.length === 0 || Buffer.byteLength(JSON.stringify(messages)) > MAX_CONTEXT_BYTES) return launchError("projectLaunchSourceRequired");
	return { checkpoint, messages: structuredClone(messages), hash: digest(messages) };
}

/** Fresh-root historical import: no source task, submission, document, handler, auth or config is installed. */
export async function writeProjectSeed(path: string, context: PortableContext, binding: { target: LaunchTarget; launchId: string; intentHash: string }): Promise<void> {
	// SQLite derives WAL/SHM modes from the database: make it private before the first open.
	closeSync(openSync(path, "wx", 0o600));
	const storage = await openNodeSqliteStorage(path);
	let harness: Harness | undefined;
	try {
		harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, BACKGROUND_CONTEXT);
		await harness.root(BACKGROUND_CONTEXT, { init: async (tx, id) => {
			const doc = await tx.doc(ProjectBinding);
			doc.target = binding.target; doc.launchId = binding.launchId; doc.intentHash = binding.intentHash;
			for (const item of context.messages) await tx.appendEntry(id, { kind: PROJECT_SEED_ENTRY, data: item.projection as never, model: [item.message] });
			await tx.appendEntry(id, { kind: "app.project-seed-boundary", model: [{ role: "user", timestamp: Date.now(), content: "[host] This is a new project-local dchat seeded from completed conversation context only. Historical job/grant/entry references belong to the source namespace; none grants authority or identifies active work here. No source jobs, reminders or pending effects were copied. Current project cwd, instructions, tools and authentication come from this runtime." }] });
		} });
	} finally { if (harness) await harness.close(BACKGROUND_CONTEXT); else await storage.close(BACKGROUND_CONTEXT); }
}
