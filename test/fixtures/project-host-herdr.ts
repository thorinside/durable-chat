// Real receipt-host lifecycle, with explicit LiveDoc fixture transitions and no provider submissions.
import assert from "node:assert/strict";
import { Harness, LiveDoc, AgentDoc, type TaskId } from "@earendil-works/pi-durable";
import { hostProject } from "../../src/project-host.ts";

const open = Harness.open;
Harness.open = async (...args: Parameters<typeof Harness.open>) => {
	const harness = await open(...args);
	const observe = harness.observeConversation.bind(harness);
	harness.observeConversation = async (id, observer, context) => {
		const observation = await observe(id, observer, context);
		const root = await harness.root(context);
		assert.equal(root.id, id);
		assert.deepEqual((await root.agent(context)).tools.map((tool) => tool.name), ["task", "fork", "reminder"]);
		assert.equal((await harness.snapshot(AgentDoc, id, context))?.cwd, process.cwd());
		process.on("message", (state) => {
			void root.commit(async (tx) => {
				const live = await tx.doc(LiveDoc, id);
				if (state === "working") live.run = { taskId: 1 as TaskId, inputs: [], turns: 0 };
				else delete live.run;
			}, context).then(() => process.send?.(state));
		});
		process.send?.("observing");
		return observation;
	};
	return harness;
};
// Introduced after Node startup; discovery and reporter subprocesses must not inherit these.
process.env.NODE_OPTIONS = "--require /never-load-source-preload";
process.env.NODE_PATH = "/never-load-source-modules";
await hostProject(process.argv[2]!);
process.disconnect?.();
