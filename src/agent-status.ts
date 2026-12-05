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
	const nodes = Object.values(graph.tasks);
	const owned = new Map<string, TaskGraphNode[]>();
	const conversations = new Map<string, TaskGraphNode[]>();
	for (const node of nodes) {
		// Only conversation-owned, ordinary work belongs to a task's owned conversation.
		// A task-owned node is reached through its actual owner, never just its transcript.
		const index = node.owner === undefined ? conversations : owned;
		if (node.background) continue;
		const key = String(node.owner ?? node.conversationId);
		const children = index.get(key) ?? [];
		children.push(node); index.set(key, children);
	}
	const pending = nodes.filter((node) =>
		node.kind === "pi.generation" || node.kind === "pi.tool" || node.kind === "pi.compaction");
	const visitedConversations = new Set<string>();
	// Index one atomic snapshot, then visit each task/conversation at most once. No
	// stale ownership cache, recursive/unbounded lookup, or external process polling.
	while (pending.length) {
		const node = pending.pop()!;
		const key = String(node.id);
		if (active.has(key)) continue;
		active.add(key);
		if (node.blocked || node.abortRequested || (node.state.status !== "pending"
			&& node.state.status !== "running" && node.state.status !== "waiting" && node.state.status !== "completing")) continue;
		if (runnable(node)) return "working";
		// A completing tool is only a holder, but its ordinary owned work can still
		// execute and hold the generation open without appearing in waiting.on.
		for (const child of owned.get(key) ?? []) pending.push(child);
		for (const id of node.conversations) {
			const conversation = String(id);
			if (visitedConversations.has(conversation)) continue;
			visitedConversations.add(conversation);
			for (const child of conversations.get(conversation) ?? []) pending.push(child);
		}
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
