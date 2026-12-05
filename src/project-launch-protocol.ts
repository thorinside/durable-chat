import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";

export const PROJECT_LAUNCH_VERSION = 1;
export const PROJECT_HELPER_VERSION = 2;
export const PROJECT_TARGET_VALIDATION_VERSION = 1;
export const PROJECT_LAUNCH_META = "io.github.thorinside.durable-chat/project-launch";
export const PROJECT_LAUNCH_TOOL = "create_runner_main_launch";
export const MAX_INTENT_AGE_MS = 120_000;
export type LaunchSelectors = { projectId: string; checkoutId?: string };
export type LaunchRequest = LaunchSelectors & { requestId?: string };
export type LaunchCreator = { kind: "apiKey" | "chat" | "service" | "job"; id: string; jobAttempt?: number };
export type LaunchTarget = { workspaceId: string; projectId: string; checkoutId: string; runnerId: string; cwd: string; routeRevision: string };
export type SourceIdentity = { mainId: string; runtimeId: string };
export type SourceCheckpoint = { conversationId: 1; entryId: number; headId?: number };
export type LaunchIntent = {
	version: 1; launchId: string; requestId: string; challenge: string; issuedAt: number; expiresAt: number;
	audience: string; creator: LaunchCreator; selectors: LaunchSelectors; target: LaunchTarget; source?: SourceIdentity;
};
export type SourceProof = { version: 1; source: SourceIdentity; checkpoint: SourceCheckpoint; intentHash: string; capability: string };
export type LaunchReceipt = {
	version: 1; launchId: string; requestId: string; intentHash: string; requestHash: string;
	creator: LaunchCreator; target: LaunchTarget; cwd: string; storePath: string; physicalKey: string;
	stateMode: "reused" | "forked"; stage: "preparing" | "prepared" | "ready";
	checkpoint?: SourceCheckpoint; mainId?: string; runtimeId?: string;
};
export type TargetInspection = { version: 1; state: "uninitialized" | "existing"; target: LaunchTarget; cwd: string; storePath: string; physicalKey: string; mainId?: string };
/** Observational owner facts, never a seed/adoption/host receipt or access grant. */
export type LiveTargetEvidence = Omit<TargetInspection, "version" | "state" | "mainId"> & {
	version: 2; state: "live"; storeIdentity: string; mainId: string; runtimeId: string; observedAt: number; readiness: "ready";
};
export type ProjectInspection = (Omit<TargetInspection, "version"> & { version: 2 }) | LiveTargetEvidence;
export type TargetValidationRequest = { sessionId: string; version: 1; expectedRuntimeId: string; target: LaunchTarget };
export type ProjectLaunchCode =
	| "projectLaunchInvalid" | "projectLaunchUnsupported" | "projectLaunchSourceRequired" | "projectLaunchProofRejected"
	| "projectLaunchExpired" | "projectLaunchConflict" | "projectLaunchStateMissing" | "projectLaunchStateAmbiguous"
	| "projectLaunchStateUnsafe" | "projectLaunchStateIncompatible" | "projectLaunchBusy" | "projectLaunchInterrupted";
const MESSAGES: Record<ProjectLaunchCode, string> = {
	projectLaunchInvalid: "Invalid project launch contract.",
	projectLaunchUnsupported: "This client cannot bind a local source to this Substrate transport; use a supported HTTP connection.",
	projectLaunchSourceRequired: "A completed, current local Main checkpoint is required for first-use project seeding.",
	projectLaunchProofRejected: "Local source consent is missing, stale, or does not match this launch.",
	projectLaunchExpired: "The launch intent expired or its clock bounds are invalid; request a new authorized intent.",
	projectLaunchConflict: "This launch conflicts with an existing request or target ownership.",
	projectLaunchStateMissing: "Previously selected or initialized project state is missing; it will not be reseeded.",
	projectLaunchStateAmbiguous: "Project storage is shared, outside the checkout, or ambiguous; select one project-local store explicitly.",
	projectLaunchStateUnsafe: "Project state, configuration, registry, or ownership has unsafe filesystem properties.",
	projectLaunchStateIncompatible: "Project state is corrupt or newer than this installed runtime; use a compatible client.",
	projectLaunchBusy: "The project or its store already has an owner or an operation in progress.",
	projectLaunchInterrupted: "Project preparation was interrupted; inspect the existing receipt/state rather than reseeding.",
};
export class ProjectLaunchError extends Error {
	readonly code: ProjectLaunchCode;
	constructor(code: ProjectLaunchCode) { super(MESSAGES[code]); this.code = code; }
}
export const launchError = (code: ProjectLaunchCode): never => { throw new ProjectLaunchError(code); };
export function isProjectLaunchCode(value: unknown): value is ProjectLaunchCode {
	return typeof value === "string" && Object.hasOwn(MESSAGES, value);
}
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const HEX = /^[0-9a-f]{64}$/;
export function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return launchError("projectLaunchInvalid");
	return value as Record<string, unknown>;
}
export function keys(value: Record<string, unknown>, allowed: readonly string[]): void {
	if (Object.keys(value).some((key) => !allowed.includes(key))) launchError("projectLaunchInvalid");
}
export function uuid(value: unknown): string {
	if (typeof value !== "string" || !UUID.test(value)) return launchError("projectLaunchInvalid");
	return value.toLowerCase();
}
function text(value: unknown, max = 256): string {
	if (typeof value !== "string" || value.length === 0 || value.length > max || /[\x00-\x1f\x7f]/.test(value)) return launchError("projectLaunchInvalid");
	return value;
}
function positive(value: unknown): number {
	if (!Number.isSafeInteger(value) || (value as number) < 1) return launchError("projectLaunchInvalid");
	return value as number;
}
export function audienceOf(value: string): string {
	try {
		const url = new URL(value);
		if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return launchError("projectLaunchUnsupported");
		return `${url.origin}${url.pathname.replace(/\/$/, "")}`;
	} catch { return launchError("projectLaunchUnsupported"); }
}
export function parseLaunchRequest(value: unknown): LaunchRequest {
	const v = object(value); keys(v, ["projectId", "checkoutId", "requestId"]);
	return { projectId: uuid(v.projectId), ...(v.checkoutId === undefined ? {} : { checkoutId: uuid(v.checkoutId) }), ...(v.requestId === undefined ? {} : { requestId: uuid(v.requestId) }) };
}
export function parseTarget(value: unknown): LaunchTarget {
	const v = object(value); keys(v, ["workspaceId", "projectId", "checkoutId", "runnerId", "cwd", "routeRevision"]);
	const cwd = text(v.cwd, 4096);
	if (!isAbsolute(cwd)) return launchError("projectLaunchInvalid");
	return { workspaceId: uuid(v.workspaceId), projectId: uuid(v.projectId), checkoutId: uuid(v.checkoutId), runnerId: uuid(v.runnerId), cwd, routeRevision: text(v.routeRevision) };
}
export function parseCreator(value: unknown): LaunchCreator {
	const v = object(value); keys(v, ["kind", "id", "jobAttempt"]);
	if (!["apiKey", "chat", "service", "job"].includes(v.kind as string) || (v.kind !== "job" && v.jobAttempt !== undefined)) return launchError("projectLaunchInvalid");
	return { kind: v.kind as LaunchCreator["kind"], id: text(v.id), ...(v.kind === "job" ? { jobAttempt: positive(v.jobAttempt) } : {}) };
}
export function parseSource(value: unknown): SourceIdentity {
	const v = object(value); keys(v, ["mainId", "runtimeId"]);
	const mainId = text(v.mainId, 200);
	if (!/^main:[0-9a-f]{32}$/.test(mainId)) return launchError("projectLaunchInvalid");
	return { mainId, runtimeId: uuid(v.runtimeId) };
}
export function parseCheckpoint(value: unknown): SourceCheckpoint {
	const v = object(value); keys(v, ["conversationId", "entryId", "headId"]);
	if (v.conversationId !== 1) return launchError("projectLaunchInvalid");
	return { conversationId: 1, entryId: positive(v.entryId), ...(v.headId === undefined ? {} : { headId: positive(v.headId) }) };
}
export function parseIntent(value: unknown, now = Date.now()): LaunchIntent {
	const v = object(value); keys(v, ["version", "launchId", "requestId", "challenge", "issuedAt", "expiresAt", "audience", "creator", "selectors", "target", "source"]);
	if (v.version !== 1 || typeof v.challenge !== "string" || !HEX.test(v.challenge)) return launchError("projectLaunchInvalid");
	const issuedAt = positive(v.issuedAt), expiresAt = positive(v.expiresAt);
	if (issuedAt > now + 5_000 || expiresAt <= now || expiresAt <= issuedAt || expiresAt - issuedAt > MAX_INTENT_AGE_MS) return launchError("projectLaunchExpired");
	const selectors = parseLaunchRequest(v.selectors);
	if (selectors.requestId !== undefined) return launchError("projectLaunchInvalid");
	const target = parseTarget(v.target);
	if (selectors.projectId !== target.projectId || (selectors.checkoutId !== undefined && selectors.checkoutId !== target.checkoutId)) return launchError("projectLaunchInvalid");
	return { version: 1, launchId: uuid(v.launchId), requestId: uuid(v.requestId), challenge: v.challenge, issuedAt, expiresAt, audience: audienceOf(text(v.audience, 2048)), creator: parseCreator(v.creator), selectors, target, ...(v.source === undefined ? {} : { source: parseSource(v.source) }) };
}
export function parseProof(value: unknown): SourceProof {
	const v = object(value); keys(v, ["version", "source", "checkpoint", "intentHash", "capability"]);
	if (v.version !== 1 || typeof v.intentHash !== "string" || !HEX.test(v.intentHash) || typeof v.capability !== "string" || !HEX.test(v.capability)) return launchError("projectLaunchInvalid");
	return { version: 1, source: parseSource(v.source), checkpoint: parseCheckpoint(v.checkpoint), intentHash: v.intentHash, capability: v.capability };
}
export function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value && typeof value === "object") return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
	return JSON.stringify(value) ?? "null";
}
export const digest = (value: unknown): string => createHash("sha256").update(canonical(value)).digest("hex");
export const intentDigest = (intent: LaunchIntent, checkpoint?: SourceCheckpoint): string => digest(checkpoint ? { intent, checkpoint } : { intent });
export const requestDigest = (intent: LaunchIntent): string => digest({ selectors: intent.selectors, target: intent.target, sourceMainId: intent.source?.mainId });
export function errorResult(error: unknown) {
	const code = error instanceof ProjectLaunchError ? error.code : "projectLaunchInterrupted";
	return { success: false as const, errorCode: code, error: MESSAGES[code] };
}

export function parseTargetValidationRequest(value: unknown): TargetValidationRequest {
	const v = object(value); keys(v, ["sessionId", "version", "expectedRuntimeId", "target"]);
	if (v.version !== PROJECT_TARGET_VALIDATION_VERSION) return launchError("projectLaunchUnsupported");
	return { version: 1, sessionId: parseSource({ mainId: v.sessionId, runtimeId: v.expectedRuntimeId }).mainId, expectedRuntimeId: uuid(v.expectedRuntimeId), target: parseTarget(v.target) };
}
/** Canonical dev:ino:birthtimeMs grammar shared by live evidence and stored metadata. */
export function parseStoreIdentity(value: unknown, code: ProjectLaunchCode = "projectLaunchInvalid"): string {
	if (typeof value !== "string" || value.length > 256 || !/^\d+:\d+:\d+(?:\.\d+)?$/.test(value)) return launchError(code);
	return value;
}
/** Strict decoding at the trusted owner boundary; consumers must additionally reserve and bind these facts. */
export function parseLiveTargetEvidence(value: unknown, now = Date.now()): LiveTargetEvidence {
	const v = object(value); keys(v, ["version", "state", "target", "cwd", "storePath", "physicalKey", "storeIdentity", "mainId", "runtimeId", "observedAt", "readiness"]);
	if (v.version !== PROJECT_HELPER_VERSION || v.state !== "live" || v.readiness !== "ready" || typeof v.physicalKey !== "string" || !HEX.test(v.physicalKey)) return launchError("projectLaunchInvalid");
	const cwd = text(v.cwd, 4096), storePath = text(v.storePath, 4096), storeIdentity = parseStoreIdentity(v.storeIdentity);
	if (!isAbsolute(cwd) || !isAbsolute(storePath)) return launchError("projectLaunchInvalid");
	const observedAt = positive(v.observedAt);
	if (observedAt > now + 5_000 || observedAt < now - 5_000) return launchError("projectLaunchExpired");
	const source = parseSource({ mainId: v.mainId, runtimeId: v.runtimeId });
	return { version: 2, state: "live", target: parseTarget(v.target), cwd, storePath, physicalKey: v.physicalKey, storeIdentity, ...source, observedAt, readiness: "ready" };
}
