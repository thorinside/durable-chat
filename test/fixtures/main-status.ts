import type { ConversationView } from "@earendil-works/pi-durable";
import type { AppRuntime } from "../../src/harness.ts";

export const view = (working = false, jobs = false) => ({ docs: {
	"pi.live": working ? { run: { taskId: 1 } } : {},
	"dchat.jobs": jobs ? { running: true } : {},
} }) as unknown as ConversationView;

export function mainFixture(initial = view(), options: { advance?: ConversationView; wait?: Promise<void>; fail?: boolean } = {}) {
	let observer: { advance(call: { kind: "value"; value: ConversationView }): void };
	let detaches = 0;
	const runtime = {
		root: { id: 1 }, context: {}, harness: {
			async observeConversation(_id: unknown, next: typeof observer) {
				observer = next;
				if (options.advance) next.advance({ kind: "value", value: options.advance });
				await options.wait;
				if (options.fail) throw new Error("optional observer unavailable");
				return { value: initial, detach() { detaches++; } };
			},
		},
	} as unknown as AppRuntime;
	return { runtime, emit(value: ConversationView) { observer.advance({ kind: "value", value }); }, detaches: () => detaches };
}
export const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
