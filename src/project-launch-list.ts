import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join, relative } from "node:path";
import { readFrames, SHARED_MAIN } from "./acp.ts";
import { protectedAncestors } from "./project-launch-lock.ts";
import { readLaunchMetadata, metadataPath, type HostObservation } from "./project-launch-journal.ts";
import { storeIdentity, type ProjectStoreOptions } from "./project-state.ts";
import { canonical, digest, launchError, object, parseLiveTargetEvidence, parseTarget, uuid, type LaunchTarget } from "./project-launch-protocol.ts";

type OwnerFacts = { target: LaunchTarget; cwd: string; storePath: string; physicalKey: string; storeIdentity: string; mainId: string; runtimeId: string; acpEndpoint: string };
export type LaunchLiveness = { state: "live" | "unavailable" | "unknown"; observedAt: number };
/** Exact current owner only. No target SQLite, config discovery, disk fallback, load, prompt or grants. */
export async function observeLaunchOwner(facts: OwnerFacts): Promise<LaunchLiveness> {
	const verdict = (state: LaunchLiveness["state"]) => ({ state, observedAt: Date.now() });
	let socket: ReturnType<typeof createConnection> | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const file = lstatSync(facts.storePath), endpoint = lstatSync(facts.acpEndpoint);
		if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1 || file.uid !== process.getuid?.() || (file.mode & 0o022) !== 0 || realpathSync(facts.storePath) !== facts.storePath || storeIdentity(facts.storePath) !== facts.storeIdentity || !endpoint.isSocket() || endpoint.uid !== process.getuid?.() || (endpoint.mode & 0o077) !== 0) return verdict("unavailable");
		protectedAncestors(facts.cwd); protectedAncestors(dirname(facts.acpEndpoint));
		const directory = lstatSync(dirname(facts.acpEndpoint));
		if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0) return verdict("unavailable");
		socket = createConnection(facts.acpEndpoint);
		const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
		let id = 0, bytes = 0;
		const fail = () => { for (const p of pending.values()) p.reject(new Error("Owner unavailable")); pending.clear(); socket?.destroy(); };
		timer = setTimeout(fail, 1000);
		socket.on("error", fail); socket.on("close", fail);
		socket.on("data", (chunk) => { bytes += chunk.length; if (bytes > 65_536) fail(); });
		readFrames(socket, (frame) => { const p = pending.get(Number(frame.id)); pending.delete(Number(frame.id)); if (frame.error) p?.reject(new Error("Owner unavailable")); else p?.resolve(frame.result); }, fail);
		const request = (method: string, params: unknown) => new Promise<any>((resolve, reject) => {
			pending.set(++id, { resolve, reject }); socket!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
		});
		const initialized = await request("initialize", { protocolVersion: 1, clientCapabilities: { _meta: { [SHARED_MAIN]: { version: 1 } } } });
		if (initialized?.agentCapabilities?._meta?.[SHARED_MAIN]?.projectTargetValidation !== 1 || initialized?._meta?.[SHARED_MAIN]?.runtimeId !== facts.runtimeId) return verdict("unavailable");
		const listed = await request("session/list", {});
		const main = Array.isArray(listed?.sessions) ? listed.sessions.find((s: any) => s?.sessionId === facts.mainId) : undefined;
		if (!main || main._meta?.[SHARED_MAIN]?.projectTargetValidation !== 1 || main._meta?.[SHARED_MAIN]?.projectLaunch?.version !== 1 || main._meta?.[SHARED_MAIN]?.projectLaunch?.runtimeId !== facts.runtimeId || typeof main.cwd !== "string" || realpathSync(main.cwd) !== facts.cwd) return verdict("unavailable");
		const result = parseLiveTargetEvidence(await request("session/project_target_validate", { sessionId: facts.mainId, version: 1, expectedRuntimeId: facts.runtimeId, target: facts.target }));
		if (canonical(result.target) !== canonical(facts.target) || result.cwd !== facts.cwd || result.storePath !== facts.storePath || result.physicalKey !== facts.physicalKey || result.storeIdentity !== facts.storeIdentity || result.mainId !== facts.mainId || result.runtimeId !== facts.runtimeId || storeIdentity(facts.storePath) !== facts.storeIdentity) return verdict("unavailable");
		return verdict("live");
	} catch { return verdict("unavailable"); }
	finally { if (timer) clearTimeout(timer); socket?.destroy(); }
}
function receiptMetadata(raw: unknown) {
	const r = object(raw), target = parseTarget(r.target);
	if (r.version !== 1 || !["preparing", "prepared", "ready"].includes(String(r.stage)) || !["reused", "forked"].includes(String(r.stateMode))) return launchError("projectLaunchStateUnsafe");
	const cwd = metadataPath(r.cwd), storePath = metadataPath(r.storePath);
	const suffix = relative(cwd, storePath);
	if (!suffix || suffix === ".." || suffix.startsWith("../") || isAbsolute(suffix) || r.physicalKey !== digest({ storePath })) return launchError("projectLaunchStateUnsafe");
	if (r.mainId !== undefined && (typeof r.mainId !== "string" || !/^main:[0-9a-f]{32}$/.test(r.mainId))) return launchError("projectLaunchStateUnsafe");
	return { launchId: uuid(r.launchId), requestId: uuid(r.requestId), target, cwd, storePath, physicalKey: String(r.physicalKey),
		stage: String(r.stage), stateMode: String(r.stateMode),
		...(r.mainId === undefined ? {} : { mainId: r.mainId as string }),
		...(r.runtimeId === undefined ? {} : { runtimeId: uuid(r.runtimeId) }),
		...(typeof r.storeIdentity === "string" && /^\d+:\d+:\d+(?:\.\d+)?$/.test(r.storeIdentity) ? { storeIdentity: r.storeIdentity } : {}) };
}
export async function listProjectLaunches(options: ProjectStoreOptions & { limit?: number; offset?: number; ipcDirectory?: string } = {}) {
	const limit = options.limit ?? 50, offset = options.offset ?? 0;
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) return launchError("projectLaunchInvalid");
	const metadata = readLaunchMetadata(options), receipts = metadata.receipts.map(receiptMetadata);
	const ids = [...new Set([...receipts.map((r) => r.launchId), ...metadata.events.map((e) => e.launchId), ...metadata.hosts.map((h) => h.launchId)])].sort();
	const page = ids.slice(offset, offset + limit);
	const launches = await Promise.all(page.map(async (launchId) => {
		const receipt = receipts.find((r) => r.launchId === launchId);
		const event = metadata.events.filter((e) => e.launchId === launchId).sort((a, b) => b.at - a.at)[0];
		const hosts = metadata.hosts.filter((h) => h.launchId === launchId).sort((a, b) => b.observedAt - a.observedAt);
		const host: HostObservation | undefined = hosts[0];
		const cwd = receipt?.cwd ?? host?.cwd, storePath = receipt?.storePath ?? host?.storePath;
		const mainId = receipt?.mainId ?? host?.mainId, runtimeId = host?.runtimeId ?? receipt?.runtimeId;
		const physicalKey = receipt?.physicalKey ?? host?.physicalKey, identity = host?.storeIdentity ?? receipt?.storeIdentity;
		const endpoint = host?.acpEndpoint ?? (storePath ? join(options.ipcDirectory ?? process.env.DCHAT_IPC_DIR ?? "/tmp", `dchat-${process.getuid?.()}`, createHash("sha256").update(storePath).digest("hex").slice(0, 24) + ".sock") : undefined);
		const consistent = !host || !receipt || (host.cwd === receipt.cwd && host.storePath === receipt.storePath && host.physicalKey === receipt.physicalKey && (!receipt.mainId || host.mainId === receipt.mainId) && (!receipt.storeIdentity || host.storeIdentity === receipt.storeIdentity));
		if (!consistent) return launchError("projectLaunchConflict");
		const liveness = receipt && cwd && storePath && mainId && runtimeId && physicalKey && identity && endpoint
			? await observeLaunchOwner({ target: receipt.target, cwd, storePath, mainId, runtimeId, physicalKey, storeIdentity: identity, acpEndpoint: endpoint })
			: { state: "unknown" as const, observedAt: Date.now() };
		// Deliberately reconstruct owner-local fields. Historical stage is NOT the current liveness verdict.
		return { launchId, requestId: receipt?.requestId ?? event?.requestId ?? null, projectId: receipt?.target.projectId ?? event?.projectId ?? null,
			checkoutId: receipt?.target.checkoutId ?? event?.checkoutId ?? null, mainId: mainId ?? null, stateMode: receipt?.stateMode ?? null, stage: receipt?.stage ?? null,
			inspectionRef: event?.inspectionRef ?? null, commandId: event?.commandId ?? null,
			attemptStage: event?.stage ?? null, outcome: event?.outcome ?? null, errorCode: event?.errorCode ?? null, at: event?.at ?? null,
			paths: { ...(cwd ? { cwd } : {}), ...(storePath ? { storePath } : {}), ...event?.paths },
			hostPid: host?.hostPid ?? null, paneId: host?.paneId ?? null,
			serverLocation: host?.serverLocation ?? null, serverSocket: host?.serverSocket ?? null,
			acpEndpoint: endpoint ?? null, liveness };
	}));
	return { version: 1 as const, launches, hasMore: ids.length > offset + limit };
}
