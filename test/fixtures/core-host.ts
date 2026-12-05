// Isolated real receipt-host/TUI with mocked terminal streams. Never a real PTY or Core daemon.
import assert from "node:assert/strict";
import { Harness } from "@earendil-works/pi-durable";
import { agentView } from "./agent-status.ts";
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
	const observe = harness.observeTaskGraph.bind(harness);
	harness.observeTaskGraph = async (observer, context) => {
		const result = await observe(observer, context);
		process.send?.({ kind: "observerReady" });
		process.on("message", (state) => {
			assert.ok(state === "working" || state === "idle");
			observer.advance({ kind: "value", value: agentView(false, state === "working"), ops: [], retired: false }, context);
		});
		return result;
	};
	return harness;
};
await hostProject(process.argv[2]!);
process.disconnect?.();
