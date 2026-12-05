import type { Observer, TaskGraph, TaskGraphNode } from "@earendil-works/pi-durable";
import type { AppRuntime } from "../../src/harness.ts";

export function node(id: number, kind = "pi.generation", status = "running", phase = "request", extra = {}): TaskGraphNode {
	return { id, kind, conversationId: id, background: false, abortRequested: false, conversations: [], state: { status, phase, ...(status === "waiting" ? { on: [], policy: "allSettled" } : {}), ...(status === "completing" ? { outcome: "completed" } : {}) }, ...extra } as unknown as TaskGraphNode;
}
export const graph = (...nodes: TaskGraphNode[]): TaskGraph => ({ tasks: Object.fromEntries(nodes.map((node) => [String(node.id), node])) });
export const agentView = (main = false, jobs = false) => graph(...(main ? [node(1)] : []), ...(jobs ? [node(2)] : []));

export function agentFixture(initial = graph(), options: { advance?: TaskGraph; wait?: Promise<void>; fail?: boolean } = {}) {
	let observer: Observer<TaskGraph>;
	let detaches = 0, subscriptions = 0;
	const runtime = {
		root: { id: 1 }, context: {}, harness: {
			async observeTaskGraph(next: typeof observer) {
				subscriptions++; observer = next;
				if (options.advance) next.advance({ kind: "value", value: options.advance, ops: [], retired: false }, {} as never);
				await options.wait;
				if (options.fail) throw new Error("optional graph unavailable");
				return { value: initial, detach() { detaches++; } };
			},
			observeConversation() { throw new Error("Core must not subscribe to transcripts"); },
		},
	} as unknown as AppRuntime;
	return { runtime, emit(value: TaskGraph) { observer.advance({ kind: "value", value, ops: [], retired: false }, {} as never); },
		detaches: () => detaches, subscriptions: () => subscriptions };
}
