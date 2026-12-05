import type { TaskGraph, TaskGraphNode } from "@earendil-works/pi-durable";
import type { MainState } from "./main-status.ts";

/**
 * pi-durable 1.5 uses pi.generation (not "agent.run") for native agent turns.
 * Observe executable work, not the job coordinator's durable running/ready receipt:
 * its run handler can be awaiting a sleeping agent, and report/handoff can be dormant.
 * A tool awaiting a shell/model/MCP result remains runnable and therefore busy.
 * Durable waits count through executable descendants or a now-ready continuation;
 * future sleeps do not.
 */
export function agentGraphState(graph: TaskGraph): MainState {
	const active = new Set<string>();
	const runnable = (node: TaskGraphNode) => !node.blocked && !node.abortRequested
		&& (node.state.status === "pending" || node.state.status === "running");
	const roots = Object.values(graph.tasks).filter((node) =>
		node.kind === "pi.generation" || node.kind === "pi.tool" || node.kind === "pi.compaction");
	const pending = [...roots];
	// Descendants include delegated durable tool work, but not arbitrary external OS processes.
	while (pending.length) {
		const node = pending.pop()!;
		const key = String(node.id);
		if (active.has(key) || node.blocked || node.abortRequested || node.state.status === "sleeping") continue;
		active.add(key);
		if (runnable(node)) return "working";
		if (node.state.status === "waiting") {
			// Terminal dependencies leave the graph before the scheduler persists the
			// waiter's next running state. It is already runnable: do not flash idle
			// between a tool settling and its agent resuming (including after restart).
			if (node.state.on.every((id) => graph.tasks[String(id)] === undefined)) return "working";
			for (const id of node.state.on) {
				const child = graph.tasks[String(id)];
				if (child) pending.push(child);
			}
		}
	}
	return "idle";
}
