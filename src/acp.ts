import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	statSync,
	unlinkSync,
} from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { LiveDoc, defineDoc } from "@earendil-works/pi-durable";
import type {
	ConversationView,
	Cursor,
	EntryId,
	EntryRecord,
	Submission,
} from "@earendil-works/pi-durable";
import { resolveConfig } from "./config.ts";
import type { AppRuntime } from "./harness.ts";
import { PACKAGE_VERSION } from "./version.ts";
import { loadedProjectBinding, mainIdForStore, registeredProjectIdentity, storeIdentity, validateOwnedProjectTarget } from "./project-state.ts";
import { PROJECT_LAUNCH_VERSION, PROJECT_TARGET_VALIDATION_VERSION, parseTargetValidationRequest, launchError, errorResult } from "./project-launch-protocol.ts";
import { seedProjection } from "./project-seed-entry.ts";
import {
	AGENT_ACCESS_PROMPT_VERSION,
	AGENT_MESSAGE_KIND,
	AGENT_MESSAGING_VERSION,
	AGENT_READ_LATEST_VERSION,
	MAX_AGENT_REQUESTS,
	agentMessageInput,
	agentRequestScope,
	decodeMainCursor,
	encodeMainCursor,
	mainReadEntry,
	mainStatus,
	parseAccessRequest,
	parseAgentAttachment,
	parseMainRead,
} from "./main-agent.ts";

export const SHARED_MAIN = "io.github.thorinside.durable-chat/shared-main";
const MAX_FRAME = 4 * 1024 * 1024;
const MAX_OUTPUT = 8 * 1024 * 1024;
const MAX_REQUESTS = 256;
type RecordValue = Record<string, any>;
export type AcpMessage = {
	jsonrpc?: string;
	id?: string | number;
	method?: string;
	params?: RecordValue;
	result?: unknown;
	error?: unknown;
};
const Requests = defineDoc<{
	requests: Record<string, { hash: string; submission: number }>;
}>({
	kind: "durable-chat.acp-requests",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ requests: {} }),
	checkpointWhen: () => false,
});
/** Agent receipts are never evicted: at capacity admission fails rather than risking duplicate paid work. */
const AgentRequests = defineDoc<{ requests: Record<string, { hash: string; submission: number }> }>({
	kind: "durable-chat.agent-requests", version: 1, scope: "conversation", history: "latest", fork: "initial",
	initial: () => ({ requests: {} }), checkpointWhen: () => false,
});
const hash = (value: string) =>
	createHash("sha256").update(value).digest("hex");

const ENDPOINT_NAME = /^[0-9a-f]{24}\.sock$/;

/**
 * The private directory holding every owner's endpoint for this user. The owner and a frontend started
 * by another service must agree without sharing an environment, so the location never depends on TMPDIR
 * or XDG_RUNTIME_DIR; DCHAT_IPC_DIR is the one explicit override. The directory is private and checked.
 */
function ownerDirectory(directory = process.env.DCHAT_IPC_DIR || "/tmp"): string {
	const uid = process.getuid?.();
	if (uid === undefined)
		throw new Error("Local ACP attachment requires Unix user isolation");
	const base = join(directory, `dchat-${uid}`);
	try {
		mkdirSync(base, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const info = lstatSync(base);
	if (
		!info.isDirectory() ||
		info.isSymbolicLink() ||
		info.uid !== uid ||
		(info.mode & 0o077) !== 0
	)
		throw new Error("Unsafe dchat IPC directory");
	return base;
}

/** Deterministic per-DB rendezvous, not cwd/process discovery. Never opens storage. */
export function ownerAddress(store: string, directory?: string): string {
	return join(
		ownerDirectory(directory),
		`${hash(realpathSync(resolve(store))).slice(0, 24)}.sock`,
	);
}

export function assertOwnerSocket(address: string): void {
	const stat = lstatSync(address);
	if (
		!stat.isSocket() ||
		stat.uid !== process.getuid!() ||
		(stat.mode & 0o077) !== 0
	)
		throw new Error("Unsafe dchat owner socket");
}

export type ListedMain = {
	/** Pass to `dchat acp --endpoint` to attach to exactly this owner. */
	endpoint: string;
	sessionId: string;
	cwd: string;
	title: string;
	model?: string;
	status?: ReturnType<typeof mainStatus>;
	agentMessaging?: number;
	agentAccessPrompt?: number;
	projectLaunch?: { version: 1; runtimeId: string };
	projectTargetValidation?: 1;
};

/** Ask one endpoint which Main it serves. A dead or silent endpoint has none. */
function probeMain(endpoint: string): Promise<ListedMain[]> {
	return new Promise((resolve) => {
		let socket: Socket;
		const finish = (mains: ListedMain[]) => {
			socket?.destroy();
			resolve(mains);
		};
		try {
			assertOwnerSocket(endpoint);
			socket = createConnection(endpoint);
		} catch {
			resolve([]);
			return;
		}
		socket.setTimeout(1500, () => finish([]));
		socket.once("error", () => finish([]));
		socket.once("close", () => finish([]));
		readFrames(
			socket,
			(message) => {
				if (message.id !== "list") return;
				const sessions = (message.result as RecordValue | undefined)?.sessions;
				finish(
					Array.isArray(sessions)
						? sessions.flatMap((session: RecordValue) =>
								typeof session?.sessionId === "string" &&
								typeof session.cwd === "string"
									? [
											{
												endpoint,
												sessionId: session.sessionId,
												cwd: session.cwd,
												title:
													typeof session.title === "string"
														? session.title
														: "dchat Main",
												...(typeof session._meta?.[SHARED_MAIN]?.model === "string"
													? { model: session._meta[SHARED_MAIN].model }
													: {}),
												...(session._meta?.[SHARED_MAIN]?.projectTargetValidation === PROJECT_TARGET_VALIDATION_VERSION ? { projectTargetValidation: PROJECT_TARGET_VALIDATION_VERSION } : {}),
												status: session._meta?.[SHARED_MAIN]?.status,
												agentMessaging: session._meta?.[SHARED_MAIN]?.agentMessaging,
												...(session._meta?.[SHARED_MAIN]?.projectLaunch?.version === 1 && typeof session._meta[SHARED_MAIN].projectLaunch.runtimeId === "string"
													? { projectLaunch: session._meta[SHARED_MAIN].projectLaunch } : {}),
												...(session._meta?.[SHARED_MAIN]?.agentAccessPrompt === AGENT_ACCESS_PROMPT_VERSION
													? { agentAccessPrompt: AGENT_ACCESS_PROMPT_VERSION }
													: {}),
											},
										]
									: [],
							)
						: [],
				);
			},
			() => finish([]),
		);
		socket.write(
			`${JSON.stringify({ jsonrpc: "2.0", id: "initialize", method: "initialize", params: { protocolVersion: 1 } })}\n${JSON.stringify({ jsonrpc: "2.0", id: "list", method: "session/list", params: {} })}\n`,
		);
	});
}

/** Every Main this user is running right now, found through the owners' endpoints. Never opens storage. */
export async function listMains(directory?: string): Promise<ListedMain[]> {
	const base = ownerDirectory(directory);
	const found = await Promise.all(
		readdirSync(base)
			.filter((name) => ENDPOINT_NAME.test(name))
			.sort()
			.map((name) => probeMain(join(base, name))),
	);
	return found.flat();
}

export function readFrames(
	socket: NodeJS.ReadableStream,
	receive: (message: AcpMessage) => void,
	fail: (error: Error) => void,
): void {
	let buffer = "";
	socket.setEncoding?.("utf8");
	socket.on("data", (chunk: string) => {
		buffer += chunk;
		if (Buffer.byteLength(buffer) > MAX_FRAME) {
			fail(new Error("ACP frame exceeds limit"));
			return;
		}
		for (;;) {
			const end = buffer.indexOf("\n");
			if (end < 0) break;
			const line = buffer.slice(0, end);
			buffer = buffer.slice(end + 1);
			try {
				const message = JSON.parse(line);
				if (!message || Array.isArray(message) || message.jsonrpc !== "2.0")
					throw new Error("Invalid ACP frame");
				receive(message);
			} catch {
				fail(new Error("Invalid ACP JSON-RPC frame"));
				return;
			}
		}
	});
}

function text(content: unknown): string {
	if (typeof content === "string") return content;
	return Array.isArray(content)
		? content
				.flatMap((block) => (block?.type === "text" ? [block.text] : []))
				.join("")
		: "";
}

/** Public Main-only translation. Private reasoning/system entries and child conversations never enter this projection. */
export function entryUpdates(
	entry: EntryRecord,
	toolIds = new Map<string, string>(),
): RecordValue[] {
	if (entry.kind === "pi.system") return [];
	const imported = seedProjection(entry);
	const historicalOrigin = imported?.visibility === "agent" ? imported.historicalOrigin : undefined;
	const result: RecordValue[] = [];
	for (const [index, message] of (entry.model ?? []).entries()) {
		const id = `entry:${entry.id}:${index}`;
		if (message.role === "user" || message.role === "assistant") {
			const value = text(message.content);
			if (value && imported?.visibility !== "internal")
				result.push({
					sessionUpdate:
						message.role === "user"
							? "user_message_chunk"
							: "agent_message_chunk",
					messageId: id,
					content: { type: "text", text: value },
					...(entry.kind === AGENT_MESSAGE_KIND ? { _meta: { [SHARED_MAIN]: { agentOrigin: entry.data } } }
						: historicalOrigin ? { _meta: { [SHARED_MAIN]: { agentOrigin: { origin: historicalOrigin, requestId: imported?.historicalRequestId }, historical: true } } } : {}),
				});
			if (message.role === "assistant")
				for (const [blockIndex, block] of message.content.entries())
					if (block.type === "toolCall") {
						if (imported?.visibility === "internal") { toolIds.delete(block.id); continue; }
						const toolCallId = `call:${entry.id}:${index}:${blockIndex}`;
						toolIds.set(block.id, toolCallId);
						result.push({
							sessionUpdate: "tool_call",
							toolCallId,
							title: block.name,
							name: block.name,
							kind: "other",
							status: "pending",
							rawInput: block.arguments,
						});
					}
		} else if (message.role === "toolResult") {
			const toolCallId = toolIds.get(message.toolCallId);
			if (!toolCallId) {
				if (imported?.visibility === "internal") continue;
				throw new Error("Main tool result has no preceding native call");
			}
			result.push({
				sessionUpdate: "tool_call_update",
				toolCallId,
				status: message.isError ? "failed" : "completed",
				...(imported?.visibility === "internal" ? {} : { content: [
					{ type: "content", content: { type: "text", text: text(message.content) } },
				] }),
			});
		}
	}
	return result;
}

export function mainSessionCheck(sessionId: unknown, expected: string): void {
	if (sessionId !== expected)
		throw Object.assign(new Error("Unknown Main session"), { rpcCode: -32002 });
}

/** The existing DB owner serves ACP; every frontend is just a pipe to this endpoint. */
export async function serveMain(
	runtime: AppRuntime,
): Promise<() => Promise<void>> {
	const address = ownerAddress(runtime.storePath);
	const sessionId = mainIdForStore(runtime.storePath);
	const runtimeId = randomUUID();
	const loadedTarget = { mainId: sessionId, runtimeId, storeIdentity: storeIdentity(runtime.storePath), binding: await loadedProjectBinding(runtime), registeredIdentity: registeredProjectIdentity(runtime.storePath) };
	// The public runtime ID identifies the owner for cancellation, not for signing cursors.
	const cursorSecret = randomBytes(32);
	const agentAnchors = new Map<string, { minEntryId: number; skipRequestId?: string }>();
	const sockets = new Set<Socket>();
	let closing = false;
	// Only called after acquiring the store's exclusive owner lock. A prior owner's stale socket is not another runtime.
	try {
		const old = lstatSync(address);
		if (!old.isSocket() || old.uid !== process.getuid!())
			throw new Error("Unsafe dchat IPC endpoint");
		await new Promise<void>((resolve, reject) => {
			const probe = createConnection(address);
			probe.setTimeout(1000, () => {
				probe.destroy();
				reject(new Error("Cannot verify stale ACP endpoint"));
			});
			probe.once("connect", () => {
				probe.destroy();
				reject(new Error("This state already has a live ACP owner"));
			});
			probe.once("error", (error: NodeJS.ErrnoException) => {
				probe.destroy();
				if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve();
				else reject(error);
			});
		});
		if (lstatSync(address).ino !== old.ino)
			throw new Error("ACP endpoint changed during owner registration");
		unlinkSync(address);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const server = createServer((socket) => {
		if (closing) { socket.destroy(); return; }
		sockets.add(socket);
		let initialized = false;
		let sharedMain = false;
		let agent: ReturnType<typeof parseAgentAttachment> | undefined;
		let loaded = false;
		let detach: (() => void) | undefined;
		let loading = false;
		let pendingViews: ConversationView[] = [];
		const seen = new Set<number>();
		const chunks = new Map<string, string>();
		const toolIds = new Map<string, string>();
		let latestRun: string | null = null;
		const send = (message: AcpMessage) => {
			if (socket.destroyed) return;
			if (socket.writableLength > MAX_OUTPUT) {
				socket.destroy(
					new Error("ACP consumer too slow; reconnect and load history"),
				);
				return;
			}
			socket.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
		};
		const update = (value: RecordValue) =>
			send({ method: "session/update", params: { sessionId, update: value } });
		const entries = (values: readonly EntryRecord[]) => {
			for (const entry of values) {
				if (seen.has(Number(entry.id))) continue;
				seen.add(Number(entry.id));
				for (const value of entryUpdates(entry, toolIds)) update(value);
			}
		};
		const view = (value: ConversationView) => {
			entries(value.entries);
			const live = value.docs["pi.live"] as RecordValue | undefined;
			latestRun = live?.run ? String(live.run.taskId) : null;
			const generation = live?.generation;
			const activeMessageId = sharedMain && generation?.message
				? `live:${latestRun}:${generation.attempt}`
				: null;
			// Live IDs are disposable only in the negotiated shared-Main profile. Standard
			// ACP chunks append (even with messageId), so generic peers get committed entries only.
			if (sharedMain && generation?.message) {
				const id = `live:${latestRun}:${generation.attempt}`;
				const current = text(generation.message.content);
				const before = chunks.get(id) ?? "";
				if (current.startsWith(before) && current.length > before.length)
					update({
						sessionUpdate: "agent_message_chunk",
						messageId: id,
						content: { type: "text", text: current.slice(before.length) },
						_meta: { [SHARED_MAIN]: { live: true } },
					});
				chunks.set(id, current);
			}
			update({
				sessionUpdate: "session_info_update",
				_meta: {
					[SHARED_MAIN]: {
						runtimeId,
						activeRunId: latestRun,
						state: live?.run ? "running" : "idle",
						permissionOwner: "terminal",
						activeMessageId,
					},
				},
			});
		};
		const stopObserving = () => {
			detach?.();
			detach = undefined;
		};
		const attach = async () => {
			stopObserving();
			// A reload replaces the stream; until it completes, this socket has no loaded Main.
			loaded = false;
			loading = true;
			pendingViews = [];
			seen.clear();
			chunks.clear();
			toolIds.clear();
			try {
				await replay();
			} catch (error) {
				// A failed replay must not keep observing and buffering views nobody will receive.
				stopObserving();
				loading = false;
				pendingViews = [];
				throw error;
			}
		};
		const replay = async () => {
			const observation = await runtime.harness.observeConversation(
				runtime.root.id,
				{
					advance(call) {
						if (call.kind !== "value") return;
						if (loading) {
							if (pendingViews.length >= 2048)
								socket.destroy(new Error("ACP replay overflow; retry load"));
							else pendingViews.push(call.value);
						} else {
							try {
								view(call.value);
							} catch {
								socket.destroy(new Error("Invalid Main history contract"));
							}
						}
					},
					end() {
						socket.end();
					},
				},
				runtime.context,
			);
			detach = observation.detach;
			if (socket.destroyed) {
				detach();
				return;
			}
			const initial = observation.value;
			if (initial.before !== undefined) {
				let cursor;
				do {
					const page = await runtime.root.entries(
						{ order: "ascending", maxEntryId: initial.before },
						128,
						cursor,
						runtime.context,
					);
					for (const entry of page.items) {
						entries([entry]);
						if (socket.writableNeedDrain)
							await new Promise<void>((resolve) => {
								const finish = () => {
									socket.off("drain", finish);
									socket.off("close", finish);
									resolve();
								};
								socket.once("drain", finish);
								socket.once("close", finish);
							});
					}
					cursor = page.next;
					if (socket.destroyed) return;
				} while (cursor !== undefined);
			}
			view(initial);
			for (const next of pendingViews) view(next);
			pendingViews = [];
			loading = false;
			loaded = true;
		};
		// Serialize admission, not long-running prompt waits: stop/new input must remain responsive.
		let admission = Promise.resolve();
		const handle = async (message: AcpMessage) => {
			if (closing) { socket.destroy(); return; }
			const { id, method, params = {} } = message;
			const reply = (result: unknown) => {
				if (id !== undefined) send({ id, result });
			};
			try {
				if (method === "initialize") {
					if (initialized) throw new Error("Already initialized");
					initialized = true;
					sharedMain = params.clientCapabilities?._meta?.[SHARED_MAIN]?.version === 1;
					reply({
						protocolVersion: 1,
						agentInfo: { name: "durable-chat", version: PACKAGE_VERSION },
						agentCapabilities: {
							loadSession: true,
							sessionCapabilities: { list: {} },
							_meta: {
								[SHARED_MAIN]: {
									version: 1,
									agentMessaging: AGENT_MESSAGING_VERSION,
									agentReadLatest: AGENT_READ_LATEST_VERSION,
									projectLaunch: PROJECT_LAUNCH_VERSION,
									projectTargetValidation: PROJECT_TARGET_VALIDATION_VERSION,
									...(runtime.onAccessRequest ? { agentAccessPrompt: AGENT_ACCESS_PROMPT_VERSION } : {}),
								},
							},
						},
						authMethods: [],
						_meta: { [SHARED_MAIN]: { runtimeId } },
					});
					return;
				}
				if (!initialized)
					throw Object.assign(new Error("Initialize first"), {
						rpcCode: -32600,
					});
				if (method === "session/list") {
					// Snapshot reads only one live-control document; it does not mount a conversation or read history.
					const status = mainStatus(await runtime.harness.snapshot(LiveDoc, runtime.root.id, runtime.context), Date.now());
					reply({
						sessions:
							params.cwd && params.cwd !== runtime.cwd
								? []
								: [
										{
											sessionId,
											cwd: runtime.cwd,
											title: "dchat Main",
											_meta: {
												[SHARED_MAIN]: {
													model: runtime.modelLabel,
													status,
													agentMessaging: AGENT_MESSAGING_VERSION,
													projectLaunch: { version: PROJECT_LAUNCH_VERSION, runtimeId },
													projectTargetValidation: PROJECT_TARGET_VALIDATION_VERSION,
													...(runtime.onAccessRequest ? { agentAccessPrompt: AGENT_ACCESS_PROMPT_VERSION } : {}),
												},
											},
										},
									],
					});
					return;
				}
				if (method === "session/new")
					throw new Error(
						"Creation disabled: attach existing Main using session/list and session/load",
					);
				mainSessionCheck(params.sessionId, sessionId);
				if (method === "session/project_target_validate") {
					try {
						if (!sharedMain) launchError("projectLaunchUnsupported");
						const request = parseTargetValidationRequest(params);
						if (request.expectedRuntimeId !== runtimeId) launchError("projectLaunchConflict");
						reply(validateOwnedProjectTarget(runtime, loadedTarget, request.target));
					} catch (error) { reply(errorResult(error)); }
					return;
				}
				if (method === "session/project_launch") {
					if (!sharedMain) throw new Error("Initialize shared Main before project launch");
					try { reply(await runtime.projectLaunch.execute(params.intent, params.proof)); }
					catch (error) { reply(errorResult(error)); }
					return;
				}
				if (method === "session/status") {
					reply(mainStatus(await runtime.harness.snapshot(LiveDoc, runtime.root.id, runtime.context), Date.now()));
					return;
				}
				if (method === "session/request_access") {
					if (!sharedMain) throw new Error("Initialize shared Main before requesting access");
					const request = parseAccessRequest(params);
					const handler = runtime.onAccessRequest;
					if (!handler) throw new Error("Main has no interactive terminal window to prompt for access");
					const controller = new AbortController();
					const onClose = () => controller.abort();
					socket.once("close", onClose);
					try {
						const decision = await handler(request, controller.signal);
						reply(decision);
					} finally {
						socket.off("close", onClose);
					}
					return;
				}
				if (method === "session/attach") {
					if (!sharedMain || loaded) throw new Error("Initialize shared Main and attach once per connection");
					agent = parseAgentAttachment(params._meta?.[SHARED_MAIN]?.agent);
					// A separate agent lease: no replay, observer, terminal ownership or cancel authority.
					loaded = true;
					reply({ agentMessaging: AGENT_MESSAGING_VERSION });
					return;
				}
				if (method === "session/load") {
					if (agent) throw new Error("Agent attachments cannot load or subscribe; use session/read");
					if (
						params.cwd !== runtime.cwd ||
						!Array.isArray(params.mcpServers) ||
						params.mcpServers.length > 0 ||
						params.systemPrompt ||
						params.additionalDirectories?.length
					)
						throw Object.assign(
							new Error(
								"Attach preserves owner's cwd, instructions and MCP tools",
							),
							{ rpcCode: -32602 },
						);
					await attach();
					reply({});
					return;
				}
				if (!loaded)
					throw Object.assign(new Error("Load Main first"), {
						rpcCode: -32002,
					});
				if (method === "session/read") {
					if (!agent?.read) throw new Error("Agent read capability required");
					const { limit, cursor, order } = parseMainRead(params);
					const scope = `${sessionId}:${JSON.stringify(agentRequestScope(agent.origin))}`;
					if (order === "latest") {
						const collected: ReturnType<typeof mainReadEntry> = [];
						let scanCursor: Cursor | undefined;
						for (let pageIndex = 0; pageIndex < 20 && collected.length < limit; pageIndex++) {
							const page = await runtime.root.entries(
								{ order: "descending" },
								Math.max(limit * 4, 40),
								scanCursor,
								runtime.context,
							);
							for (const entry of page.items) {
								const projected = mainReadEntry(entry);
								for (let index = projected.length - 1; index >= 0 && collected.length < limit; index--)
									collected.push(projected[index]!);
								if (collected.length >= limit) break;
							}
							if (page.next === undefined) break;
							scanCursor = page.next;
						}
						reply({ entries: collected.reverse(), untrusted: true });
						return;
					}
					const decoded = cursor === undefined ? undefined : decodeMainCursor(cursor, cursorSecret, scope);
					if (decoded && decoded.__mainAnchor === true && typeof decoded.minEntryId === "number") {
						const skipRequestId = typeof decoded.skipRequestId === "string" ? decoded.skipRequestId : undefined;
						const page = await runtime.root.entries(
							{ order: "ascending", minEntryId: decoded.minEntryId as EntryId },
							limit,
							undefined,
							runtime.context,
						);
						const projected = page.items
							.flatMap(mainReadEntry)
							.filter((entry) => !skipRequestId || entry.requestId !== skipRequestId);
						reply({
							entries: projected,
							untrusted: true,
							...(page.next === undefined ? {} : { nextCursor: encodeMainCursor(page.next, cursorSecret, scope) }),
						});
						return;
					}
					const page = await runtime.root.entries({ order: "ascending" }, limit, decoded, runtime.context);
					reply({
						entries: page.items.flatMap(mainReadEntry),
						untrusted: true,
						...(page.next === undefined ? {} : { nextCursor: encodeMainCursor(page.next, cursorSecret, scope) }),
					});
					return;
				}
				if (method === "session/cancel") {
					if (agent) throw new Error("Agent attachments have no cancellation authority");
					const expected = params._meta?.[SHARED_MAIN];
					if (expected?.runtimeId && expected.runtimeId !== runtimeId) return;
					// Native scope, including queued input on either frontend; never background job tasks.
					const completion = runtime.root.abort(runtime.context);
					void completion.catch(() => socket.destroy());
					return;
				}
				if (method !== "session/prompt")
					throw Object.assign(new Error("Unsupported ACP method"), {
						rpcCode: -32601,
					});
				if (agent && !agent.send) throw new Error("Agent send capability required");
				if (!Array.isArray(params.prompt) || params.prompt.length === 0)
					throw Object.assign(new Error("Nonempty prompt required"), {
						rpcCode: -32602,
					});
				if (agent && (params.prompt.length !== 1 || params.prompt[0]?.type !== "text" || typeof params.prompt[0]?.text !== "string" || !params.prompt[0].text.trim()))
					throw new Error("Agent send accepts exactly one nonempty text block");
				const content = params.prompt
					.map((block: RecordValue) => {
						if (block.type === "text" && typeof block.text === "string")
							return block.text;
						if (block.type === "resource_link" && typeof block.uri === "string")
							return `${block.name ?? "Resource"}: ${block.uri}`;
						throw Object.assign(
							new Error("Only text and resource_link prompts are supported"),
							{ rpcCode: -32602 },
						);
					})
					.join("\n");
				const suppliedKey = params._meta?.[SHARED_MAIN]?.requestId;
				// JSON-RPC IDs correlate replies, not durable retries. Without an extension key,
				// each prompt admission is new input, even when the caller reuses its RPC ID.
				if (agent && suppliedKey === undefined) throw new Error("Agent send requires a stable requestId");
				const key = suppliedKey === undefined ? randomUUID() : suppliedKey;
				if (typeof key !== "string" || key.length > 128 || !key)
					throw Object.assign(
						new Error("shared-main requestId must be a nonempty string of at most 128 characters"),
						{ rpcCode: -32602 },
					);
				if (content.length > 100_000)
					throw Object.assign(
						new Error("Main input exceeds 100000 characters"),
						{ rpcCode: -32602 },
					);
				const origin = agent?.origin;
				const scope = origin ? agentRequestScope(origin) : undefined;
				// Hash caller-supplied text, not its model-facing label, so existing receipts still match.
				const fingerprint = scope ? hash(JSON.stringify({ content, scope })) : hash(content);
				const receiptKey = scope ? `${hash(JSON.stringify(scope))}:${key}` : key;
				let submissionId = 0;
				await runtime.root.commit(async (tx) => {
					const requests = await tx.doc(origin ? AgentRequests : Requests, runtime.root.id);
					const existing = requests.requests[receiptKey];
					if (origin && !existing && Object.keys(requests.requests).length >= MAX_AGENT_REQUESTS)
						throw new Error("Agent receipt capacity reached; nothing was sent. Owner intervention required; do not retry under a new ID.");
					if (existing && existing.hash !== fingerprint)
						throw new Error("requestId already identifies different input");
					submissionId =
						existing?.submission ??
						Number(
							await runtime.root.submit(tx, {
								type: "input",
								content: origin ? agentMessageInput(origin, content) : content,
								whenBusy: "followUp",
								requestId: origin ? `agent:${receiptKey}` : `acp:${key}`,
								...(origin ? { entry: { kind: AGENT_MESSAGE_KIND, data: { origin, requestId: key } } } : {}),
							}),
						);
					if (!existing) {
						requests.requests[receiptKey] = {
							hash: fingerprint,
							submission: submissionId,
						};
						// Human ACP retains its existing recent-input window. Agent receipts are never evicted.
						const keys = Object.keys(requests.requests);
						for (const old of origin ? [] : keys.slice(0, Math.max(0, keys.length - MAX_REQUESTS)))
							delete requests.requests[old];
					}
				}, runtime.context);
				if (agent) {
					let anchor = agentAnchors.get(receiptKey);
					if (!anchor) {
						const tail = await runtime.root.entries({ order: "descending" }, 1, undefined, runtime.context);
						const latest = tail.items[0];
						const latestIsThisMessage =
							latest?.kind === AGENT_MESSAGE_KIND &&
							(latest.data as { requestId?: string } | undefined)?.requestId === key;
						anchor = latestIsThisMessage
							? { minEntryId: Number(latest.id) + 1 }
							: { minEntryId: latest ? Number(latest.id) + 1 : 1, skipRequestId: key };
						agentAnchors.set(receiptKey, anchor);
					}
					const cursorScope = `${sessionId}:${JSON.stringify(scope!)}`;
					const nextCursor = encodeMainCursor(
						{
							__mainAnchor: true,
							minEntryId: anchor.minEntryId,
							...(anchor.skipRequestId === undefined ? {} : { skipRequestId: anchor.skipRequestId }),
						},
						cursorSecret,
						cursorScope,
					);
					// Admission is durable, not proof of an answer; never push replies/history to this lease.
					reply({ _meta: { [SHARED_MAIN]: { requestId: key, submissionId, status: "accepted", nextCursor } } });
					return;
				}
				update({
					sessionUpdate: "session_info_update",
					_meta: {
						[SHARED_MAIN]: { requestId: key, submissionId, status: "accepted" },
					},
				});
				const submission = await runtime.harness.submission(
					submissionId as Submission["id"],
					runtime.context,
				);
				void submission!
					.wait(runtime.context)
					.then((settled) => {
						if (settled.status === "done") reply({ stopReason: "end_turn" });
						else if (settled.reason === "aborted")
							reply({ stopReason: "cancelled" });
						else
							send({
								id,
								error: {
									code: -32603,
									message: `Main did not answer: ${settled.reason}`,
								},
							});
					})
					.catch(() => {
						if (!socket.destroyed)
							send({
								id,
								error: { code: -32603, message: "Main owner unavailable" },
							});
					});
			} catch (error) {
				if (id !== undefined)
					send({
						id,
						error: {
							code: (error as { rpcCode?: number }).rpcCode ?? -32603,
							message:
								error instanceof Error ? error.message : "ACP operation failed",
						},
					});
			}
		};
		readFrames(
			socket,
			(message) => {
				admission = admission
					.then(() => handle(message))
					.catch(() => {
						socket.destroy();
					});
			},
			() => {
				socket.destroy();
			},
		);
		socket.on("error", () => {});
		socket.on("close", () => {
			detach?.();
			sockets.delete(socket);
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(address, () => {
			chmodSync(address, 0o600);
			resolve();
		});
	});
	runtime.projectLaunch.bind(sessionId, runtimeId);
	return async () => {
		closing = true;
		runtime.projectLaunch.unbind();
		const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
		for (const socket of sockets) socket.destroy();
		await stopped;
		try {
			unlinkSync(address);
		} catch {}
	};
}

/**
 * Stdio frontend: a private pipe only; deliberately has no openRuntime dependency. With `endpoint` it
 * attaches to exactly the owner `listMains` reported; otherwise to the owner of the configured store.
 */
export async function acpFrontend(
	options: { store?: string; configPath?: string; endpoint?: string } = {},
): Promise<void> {
	let address: string;
	if (options.endpoint !== undefined) {
		address = resolve(options.endpoint);
		if (
			dirname(address) !== ownerDirectory() ||
			!ENDPOINT_NAME.test(basename(address))
		)
			throw new Error("Not a dchat owner endpoint");
	} else address = ownerAddress(resolveConfig(options).storePath);
	assertOwnerSocket(address);
	const socket = createConnection(address);
	await new Promise<void>((resolve, reject) => {
		socket.once("connect", resolve);
		socket.once("error", reject);
	});
	process.stdin.pipe(socket);
	socket.pipe(process.stdout);
	await new Promise<void>((resolve, reject) => {
		socket.on("error", reject);
		socket.on("close", resolve);
	});
	process.stdin.unpipe(socket);
	process.stdin.pause();
}
