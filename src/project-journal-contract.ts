import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { canonical, isProjectLaunchCode, keys, launchError, object, uuid, type ProjectLaunchCode } from "./project-launch-protocol.ts";

export type JournalStoreOptions = { registryDir?: string };
export const projectJournalDirectory = (): string => join(homedir(), ".local/share/durable-chat/project-launch");
export const JOURNAL_SCHEMA_ID = "durable-chat.launch-journal.append.v1" as const;
export const MAX_JOURNAL_EVENT_BYTES = 65_536;
export type JournalDescriptor = { version: 1; schemaId: typeof JOURNAL_SCHEMA_ID; registryPath: string; registryIdentity: string; registryId: string };
export function parseJournalDescriptor(raw: unknown): JournalDescriptor {
	const v = object(raw); keys(v, ["version", "schemaId", "registryPath", "registryIdentity", "registryId"]);
	if (v.version !== 1 || v.schemaId !== JOURNAL_SCHEMA_ID) return launchError("projectLaunchUnsupported");
	if (typeof v.registryIdentity !== "string" || v.registryIdentity.length > 256 || !/^\d+:\d+:\d+$/.test(v.registryIdentity)) return launchError("projectLaunchInvalid");
	return { version: 1, schemaId: JOURNAL_SCHEMA_ID, registryPath: metadataPath(v.registryPath), registryIdentity: v.registryIdentity, registryId: uuid(v.registryId) };
}

export const JOURNAL_PROTOCOL = { version: 1, projectJournal: 1 } as const;
const STAGES = ["protocol", "inspect", "prepare", "host", "reconcile", "observe"] as const;
const OUTCOMES = ["started", "succeeded", "failed", "unknown"] as const;
const PATHS = ["cwd", "storePath", "acpEndpoint", "serverLocation", "serverSocket"] as const;
export type JournalPaths = Partial<Record<typeof PATHS[number], string>>;
export type LaunchJournalEvent = {
	version: 1; eventId: string; launchId: string; requestId?: string; projectId?: string; checkoutId?: string; commandId?: string; inspectionRef?: string;
	stage: typeof STAGES[number]; outcome: typeof OUTCOMES[number]; at: number; errorCode?: ProjectLaunchCode; paths?: JournalPaths;
};
export function metadataPath(value: unknown): string {
	if (typeof value !== "string" || value.length > 4096 || !isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) return launchError("projectLaunchInvalid");
	return value;
}
export function metadataTime(value: unknown): number {
	if (!Number.isSafeInteger(value) || Number(value) < 1) return launchError("projectLaunchInvalid");
	return Number(value);
}
export function parseJournalEvent(value: unknown): LaunchJournalEvent {
	const v = object(value);
	keys(v, ["version", "eventId", "launchId", "requestId", "projectId", "checkoutId", "stage", "outcome", "at", "errorCode", "paths", "commandId", "inspectionRef"]);
	if (v.version !== 1 || !STAGES.includes(v.stage as never) || !OUTCOMES.includes(v.outcome as never) || (v.errorCode !== undefined && !isProjectLaunchCode(v.errorCode))) return launchError("projectLaunchInvalid");
	const paths: JournalPaths = {};
	if (v.paths !== undefined) {
		const p = object(v.paths); keys(p, PATHS);
		for (const name of PATHS) if (p[name] !== undefined) paths[name] = metadataPath(p[name]);
	}
	const event = { version: 1 as const, eventId: uuid(v.eventId), launchId: uuid(v.launchId),
		...(v.requestId === undefined ? {} : { requestId: uuid(v.requestId) }),
		...(v.projectId === undefined ? {} : { projectId: uuid(v.projectId) }),
		...(v.checkoutId === undefined ? {} : { checkoutId: uuid(v.checkoutId) }),
		...(v.commandId === undefined ? {} : { commandId: uuid(v.commandId) }),
		...(v.inspectionRef === undefined ? {} : { inspectionRef: uuid(v.inspectionRef) }),
		stage: v.stage as LaunchJournalEvent["stage"], outcome: v.outcome as LaunchJournalEvent["outcome"], at: metadataTime(v.at),
		...(v.errorCode === undefined ? {} : { errorCode: v.errorCode as ProjectLaunchCode }),
		...(v.paths === undefined ? {} : { paths }) };
	if (Buffer.byteLength(canonical(event)) > MAX_JOURNAL_EVENT_BYTES) return launchError("projectLaunchInvalid");
	return event;
}
