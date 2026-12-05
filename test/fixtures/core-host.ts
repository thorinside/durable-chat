// Isolated real receipt-host/TUI with mocked terminal streams. Never a real PTY or Core daemon.
import assert from "node:assert/strict";
import { Harness, LiveDoc, type TaskId } from "@earendil-works/pi-durable";
import { hostProject } from "../../src/project-host.ts";

if (process.argv[3] === "tty") {
	Object.defineProperty(process.stdin, "isTTY", { value: true });
	Object.defineProperty(process.stdout, "isTTY", { value: true });
	Object.assign(process.stdout, { columns: 80, rows: 24 });
	process.stdin.setRawMode = () => process.stdin;
}
const open = Harness.open;
Harness.open = async (...args: Parameters<typeof Harness.open>) => {
	assert.equal(Object.keys(process.env).some((name) => name.startsWith("HC_")), false, "HC context must never reach runtime discovery");
	assert.equal(process.env.SOURCE_ONLY_AUTH, undefined);
	const harness = await open(...args);
	const observe = harness.observeConversation.bind(harness);
	harness.observeConversation = async (id, observer, context) => {
		const result = await observe(id, observer, context);
		const root = await harness.root(context);
		process.send?.({ kind: "observerReady" });
		process.on("message", (state) => {
			assert.ok(state === "working" || state === "idle");
			void root.commit(async (tx) => {
				const live = await tx.doc(LiveDoc, id);
				if (state === "working") live.run = { taskId: 1 as TaskId, inputs: [], turns: 0 };
				else delete live.run;
			}, context).catch(() => { process.exitCode = 1; process.kill(process.pid, "SIGTERM"); });
		});
		return result;
	};
	return harness;
};
await hostProject(process.argv[2]!);
process.disconnect?.();
