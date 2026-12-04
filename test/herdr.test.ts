import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ownerAddress, readFrames } from "../src/acp.ts";
import { openRuntime } from "../src/harness.ts";
import { createHerdrReporter } from "../src/herdr.ts";

test("Herdr reporting requires a Herdr pane and socket", () => {
	assert.equal(createHerdrReporter({ HERDR_PANE_ID: "w1:p1", HERDR_SOCKET_PATH: "/tmp/herdr.sock" }), undefined);
	assert.equal(createHerdrReporter({ HERDR_ENV: "1", HERDR_SOCKET_PATH: "/tmp/herdr.sock" }), undefined);
	assert.equal(createHerdrReporter({ HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" }), undefined);
});

test("Herdr sees Main start and finish an ACP prompt, then releases the pane", { timeout: 15_000 }, async () => {
	const directory = mkdtempSync("/tmp/dchat-herdr-");
	const config = join(directory, "config.yaml");
	const store = join(directory, "state.sqlite");
	const bin = join(directory, "herdr helper");
	const log = join(directory, "events");
	writeFileSync(config, `provider: faux\ncodemode: false\nstore: ${JSON.stringify(store)}\nmcp:\n  enabled: false\n`);
	writeFileSync(bin, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$EVENT_LOG"\n', { mode: 0o700 });
	writeFileSync(log, "");
	const reporter = createHerdrReporter({
		HERDR_ENV: "1", HERDR_PANE_ID: "w1:p2", HERDR_SOCKET_PATH: "/tmp/herdr.sock",
		HERDR_BIN_PATH: bin, EVENT_LOG: log,
	})!;
	const events = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
	const waitFor = async (n: number) => {
		for (let i = 0; i < 200 && events().length < n; i++) await delay(10);
		assert.equal(events().length, n);
	};
	const previousIpc = process.env.DCHAT_IPC_DIR;
	process.env.DCHAT_IPC_DIR = directory;
	try {
		const runtime = await openRuntime({ configPath: config });
		try {
			const detach = await reporter.watch(runtime);
			assert.ok(detach);
			const socket = createConnection(ownerAddress(store));
			try {
				let reply: ((result: any) => void) | undefined;
				let fail: ((error: Error) => void) | undefined;
				readFrames(socket, (message) => {
					if (message.id === undefined) return;
					if (message.error) fail?.(new Error(JSON.stringify(message.error)));
					else reply?.(message.result);
				}, (message) => fail?.(new Error(message)));
				socket.on("error", (error) => fail?.(error));
				let id = 0;
				const rpc = (method: string, params = {}) => new Promise<any>((resolve, reject) => {
					reply = resolve;
					fail = reject;
					socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })}\n`);
				});
				await rpc("initialize", { protocolVersion: 1 });
				const { sessions: [{ sessionId, cwd }] } = await rpc("session/list");
				await rpc("session/load", { sessionId, cwd, mcpServers: [] });
				await waitFor(1);
				await rpc("session/prompt", { sessionId, prompt: [{ type: "text", text: "Hello from ACP" }] });
				await waitFor(3);
			} finally {
				socket.destroy();
				detach();
			}
		} finally {
			try { await runtime.close(); }
			finally { await reporter.close(); }
		}
		assert.deepEqual(events(), [
			"pane report-agent w1:p2 --source dchat --agent dchat --state idle",
			"pane report-agent w1:p2 --source dchat --agent dchat --state working",
			"pane report-agent w1:p2 --source dchat --agent dchat --state idle",
			"pane release-agent w1:p2 --source dchat --agent dchat",
		]);
	} finally {
		if (previousIpc === undefined) delete process.env.DCHAT_IPC_DIR;
		else process.env.DCHAT_IPC_DIR = previousIpc;
		rmSync(directory, { recursive: true, force: true });
	}
});
