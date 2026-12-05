import type { DatabaseSync } from "node:sqlite";
import { launchError, uuid } from "./project-launch-protocol.ts";
import { JOURNAL_SCHEMA_ID } from "./project-journal-contract.ts";

export const JOURNAL_TABLE_SQL = {
	launch_journal: "CREATE TABLE launch_journal (eventId TEXT PRIMARY KEY, launchId TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL)",
	launch_hosts: "CREATE TABLE launch_hosts (runtimeId TEXT PRIMARY KEY, launchId TEXT NOT NULL, observedAt INTEGER NOT NULL, data TEXT NOT NULL)",
	launch_journal_kind: "CREATE TABLE launch_journal_kind (singleton INTEGER PRIMARY KEY CHECK(singleton=1), schemaId TEXT NOT NULL, registryId TEXT NOT NULL)",
	receipts: "CREATE TABLE receipts (launchId TEXT PRIMARY KEY, requestKey TEXT NOT NULL UNIQUE, requestHash TEXT NOT NULL, data TEXT NOT NULL)",
	targets: "CREATE TABLE targets (physicalKey TEXT PRIMARY KEY, identity TEXT NOT NULL, initialized INTEGER NOT NULL DEFAULT 0)",
} as const;
const normalized = (value: string) => value.replace(/\s+/g, "").replace(/IFNOTEXISTS/gi, "").toUpperCase();

/** Read-only metadata recognition shared by initialization, protected append, listing and recovery.
 * No triggers/views/custom SQL objects; only explicit writer initialization accepts an empty schema.
 */
export function readJournalSchema(db: DatabaseSync, requireMarker = false, allowEmpty = false): { ownership: boolean; journal: boolean } {
	const rows = db.prepare("SELECT type,name,sql FROM sqlite_schema").all() as Array<{ type: string; name: string; sql: string | null }>;
	for (const row of rows) {
		if (row.type === "index" && row.sql === null && row.name.startsWith("sqlite_autoindex_")) continue;
		if (row.type !== "table" || !Object.hasOwn(JOURNAL_TABLE_SQL, row.name) || typeof row.sql !== "string" || normalized(row.sql) !== normalized(JOURNAL_TABLE_SQL[row.name as keyof typeof JOURNAL_TABLE_SQL])) return launchError("projectLaunchStateIncompatible");
	}
	const has = (name: string) => rows.some((r) => r.type === "table" && r.name === name);
	// Journal-only is legitimate; half an ownership/journal pair is not an absence fact.
	if (has("receipts") !== has("targets") || has("launch_journal") !== has("launch_hosts")) return launchError("projectLaunchStateIncompatible");
	if ((requireMarker || has("launch_journal_kind")) && ["launch_journal", "launch_hosts", "launch_journal_kind"].some((name) => !has(name))) return launchError("projectLaunchStateIncompatible");
	if (!allowEmpty && !has("receipts") && !has("launch_journal")) return launchError("projectLaunchStateIncompatible");
	if (has("launch_journal_kind")) readJournalKind(db);
	return { ownership: has("receipts"), journal: has("launch_journal") };
}
export function assertJournalSchema(db: DatabaseSync, requireMarker: boolean): void { readJournalSchema(db, requireMarker, true); }
export function readJournalKind(db: DatabaseSync): { schemaId: string; registryId: string } {
	const rows = db.prepare("SELECT singleton,schemaId,registryId FROM launch_journal_kind").all() as Array<{ singleton: number; schemaId: string; registryId: string }>;
	if (rows.length !== 1 || rows[0]!.singleton !== 1 || rows[0]!.schemaId !== JOURNAL_SCHEMA_ID) return launchError("projectLaunchStateIncompatible");
	return { schemaId: JOURNAL_SCHEMA_ID, registryId: uuid(rows[0]!.registryId) };
}
