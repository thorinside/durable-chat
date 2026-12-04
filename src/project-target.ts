import { createConnection } from "node:net";
import { realpathSync } from "node:fs";
import { assertOwnerSocket, ownerAddress, readFrames, SHARED_MAIN } from "./acp.ts";
import { inspectProjectTarget, resolveProjectTarget, storeIdentity, type ProjectStoreOptions } from "./project-state.ts";
import { canonical, isProjectLaunchCode, launchError, parseLiveTargetEvidence, PROJECT_HELPER_VERSION, PROJECT_TARGET_VALIDATION_VERSION, uuid, type LaunchTarget, type LiveTargetEvidence, type ProjectInspection, type TargetInspection } from "./project-launch-protocol.ts";

/** An absent endpoint permits stopped-state inspection. A connected but unproven owner never does. */
async function inspectOwner(selected: TargetInspection): Promise<LiveTargetEvidence | undefined> {
	const endpoint = ownerAddress(selected.storePath);
	try { assertOwnerSocket(endpoint); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; return launchError("projectLaunchStateUnsafe"); }
	const socket = createConnection(endpoint);
	const pending = new Map<number, { resolve(value: any): void; reject(error: unknown): void }>();
	let next = 0;
	const failed = () => { for (const waiter of pending.values()) waiter.reject(new Error("Owner unavailable")); pending.clear(); };
	const deadline = setTimeout(() => { failed(); socket.destroy(); }, 5_000);
	try {
		const connected = await new Promise<boolean>((resolve, reject) => {
			socket.once("connect", () => resolve(true));
			socket.once("error", (error: NodeJS.ErrnoException) => ["ENOENT", "ECONNREFUSED"].includes(error.code ?? "") ? resolve(false) : reject(error));
			socket.once("close", () => reject(new Error("Owner unavailable")));
		});
		if (!connected) return;
		socket.on("error", failed); socket.on("close", failed);
		readFrames(socket, (frame) => {
			if (typeof frame.id !== "number") return;
			const waiter = pending.get(frame.id); pending.delete(frame.id);
			if (frame.error) waiter?.reject(new Error("Owner RPC rejected")); else waiter?.resolve(frame.result);
		}, () => { failed(); socket.destroy(); });
		const request = (method: string, params: unknown) => new Promise<any>((resolve, reject) => {
			const id = ++next; pending.set(id, { resolve, reject });
			socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
		});
		const initialized = await request("initialize", { protocolVersion: 1, clientCapabilities: { _meta: { [SHARED_MAIN]: { version: 1 } } } });
		if (initialized?.agentCapabilities?._meta?.[SHARED_MAIN]?.projectTargetValidation !== PROJECT_TARGET_VALIDATION_VERSION) return launchError("projectLaunchUnsupported");
		const runtimeId = uuid(initialized?._meta?.[SHARED_MAIN]?.runtimeId);
		const listed = await request("session/list", {});
		const main = Array.isArray(listed?.sessions) ? listed.sessions.find((item: any) => item?.sessionId === selected.mainId) : undefined;
		if (!main || typeof main.cwd !== "string" || realpathSync(main.cwd) !== selected.cwd || main._meta?.[SHARED_MAIN]?.projectTargetValidation !== PROJECT_TARGET_VALIDATION_VERSION || main._meta?.[SHARED_MAIN]?.projectLaunch?.runtimeId !== runtimeId) return launchError("projectLaunchConflict");
		const result = await request("session/project_target_validate", { sessionId: selected.mainId, version: PROJECT_TARGET_VALIDATION_VERSION, expectedRuntimeId: runtimeId, target: selected.target });
		if (result?.success === false) return launchError(isProjectLaunchCode(result.errorCode) ? result.errorCode : "projectLaunchInvalid");
		const evidence = parseLiveTargetEvidence(result), current = resolveProjectTarget(selected.target);
		if (canonical(evidence.target) !== canonical(selected.target) || evidence.cwd !== current.cwd || evidence.storePath !== current.storePath || evidence.physicalKey !== current.physicalKey || evidence.mainId !== current.mainId || evidence.runtimeId !== runtimeId || evidence.storeIdentity !== storeIdentity(current.storePath)) return launchError("projectLaunchConflict");
		return evidence;
	} catch (error) {
		if (error instanceof Error && "code" in error && isProjectLaunchCode(error.code)) throw error;
		return launchError("projectLaunchInterrupted");
	} finally { clearTimeout(deadline); failed(); socket.destroy(); }
}

/** Host-agnostic admission observation: live facts never become a publication/host receipt here. */
export async function inspectProjectTargetForLaunch(target: LaunchTarget, options: ProjectStoreOptions = {}): Promise<ProjectInspection> {
	const selected = resolveProjectTarget(target);
	if (selected.state === "existing") {
		const live = await inspectOwner(selected);
		if (live) return live;
	}
	return { ...inspectProjectTarget(target, options), version: PROJECT_HELPER_VERSION };
}
