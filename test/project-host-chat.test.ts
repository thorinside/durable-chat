import { test } from "node:test";
import assert from "node:assert/strict";
import type { AppRuntime } from "../src/harness.ts";
import type { RuntimeNotice } from "../src/models.ts";
import type { InteractiveExit } from "../src/reboot.ts";
import { HOSTED_RUNTIME_LOCKED, hostedChat, hostPresentation } from "../src/project-host.ts";

const runtime = {} as AppRuntime;

test("a hosted Main shows the chat only when the host has a terminal", () => {
	assert.equal(hostPresentation({ isTTY: true }, { isTTY: true }), "chat");
	assert.equal(hostPresentation({ isTTY: false }, { isTTY: true }), "jobs");
	assert.equal(hostPresentation({ isTTY: true }, {}), "jobs");
	assert.equal(hostPresentation({}, {}), "jobs");
});

test("hosted chat declines runtime replacement in place and ends on quit", async () => {
	const exits: InteractiveExit[] = ["reboot", { modelId: "other" }, { provider: "other" }, { rollbackFrom: "/x" }, "quit"];
	const notices: (RuntimeNotice | undefined)[] = [];
	const signal = new AbortController().signal;
	await hostedChat(runtime, signal, async (seen, notice, options) => {
		assert.equal(seen, runtime);
		assert.equal(options.signal, signal);
		notices.push(notice);
		return exits.shift()!;
	});
	assert.equal(exits.length, 0);
	assert.deepEqual(notices, [undefined, ...Array(4).fill({ text: HOSTED_RUNTIME_LOCKED, error: true })]);
});

test("hosted chat ends when the host shutdown signal fires", async () => {
	const controller = new AbortController();
	let opened = 0;
	await hostedChat(runtime, controller.signal, async (_runtime, _notice, options) => {
		opened++;
		controller.abort();
		assert.equal(options.signal.aborted, true);
		return "reboot";
	});
	assert.equal(opened, 1);
	let late = 0;
	await hostedChat(runtime, controller.signal, async () => {
		late++;
		return "quit";
	});
	assert.equal(late, 0);
});
