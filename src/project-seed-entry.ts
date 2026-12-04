import type { EntryRecord } from "@earendil-works/pi-durable";
import type { AgentOrigin } from "./main-agent.ts";

export const PROJECT_SEED_ENTRY = "app.project-seed";
export type SeedProjection = {
	version: 1;
	visibility: "human" | "assistant" | "agent" | "internal";
	historicalOrigin?: AgentOrigin;
	historicalRequestId?: string;
};
export function seedProjection(entry: Pick<EntryRecord, "kind" | "data">): SeedProjection | undefined {
	if (entry.kind !== PROJECT_SEED_ENTRY) return undefined;
	const data = entry.data as Partial<SeedProjection> | undefined;
	if (data?.version !== 1 || !["human", "assistant", "agent", "internal"].includes(data.visibility ?? "")) throw new Error("Invalid project seed projection");
	return data as SeedProjection;
}
