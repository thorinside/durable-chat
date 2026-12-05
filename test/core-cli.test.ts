import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ownerAddress } from "../src/acp.ts";

async function fixture(t: TestContext) {
	const dir = realpathSync(mkdtempSync("/tmp/dhcc-")), ipc = join(dir, "ipc"), socket = join(dir, "core.sock"), config = join(dir, "offline.yaml"), store = join(dir, "state.sqlite");
	for (const path of [ipc, join(dir, "home"), join(dir, "config"), join(dir, "data")]) mkdirSync(path, { mode: 0o700 });
	chmodSync(dir, 0o700);
	writeFileSync(config, `provider: faux\ncodemode: false\nautoContinue: false\nstore: ${JSON.stringify(store)}\nmcp:\n  enabled: false\n`);
	const server = createServer(() => assert.fail("Core must not be contacted"));
	await new Promise<void>((resolve) => server.listen(socket, resolve)); chmodSync(socket, 0o600);
	t.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); });
	const env = { PATH: "/usr/bin:/bin", HOME: join(dir, "home"), XDG_CONFIG_HOME: join(dir, "config"), XDG_DATA_HOME: join(dir, "data"), DCHAT_IPC_DIR: ipc, HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: socket };
	return { dir, config, store, ipc, env };
}
function run(t: TestContext, setup: Awaited<ReturnType<typeof fixture>>, presentation: "tty" | "pipe", args: string[]) {
	const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", new URL("./fixtures/core-cli.ts", import.meta.url).pathname, presentation, ...args], { cwd: setup.dir, env: setup.env, stdio: ["pipe", "pipe", "pipe"] });
	const closed = once(child, "close"); let stdout = "", stderr = "";
	const listeners = new Set<() => void>();
	child.stdout.on("data", (data) => { stdout += data; for (const notify of listeners) notify(); });
	child.stderr.on("data", (data) => { stderr += data; });
	child.on("exit", () => { for (const notify of listeners) notify(); });
	t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await closed; });
	const wait = (predicate: (text: string) => boolean) => new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => finish(new Error(`CLI deadline: ${stderr}`)), 10_000);
		const finish = (error?: Error) => { clearTimeout(timer); listeners.delete(check); error ? reject(error) : resolve(); };
		const check = () => { if (predicate(stdout)) finish(); else if (child.exitCode !== null || child.signalCode !== null) finish(new Error(`CLI early exit: ${stderr}`)); };
		listeners.add(check); check();
	});
	return { child, wait, closed, stdout: () => stdout, stderr: () => stderr };
}

for (const args of [["chat"], ["--plain"]]) test(`interactive ${args.join(" ")} gets Core status, plain pipe does not`, { timeout: 15_000 }, async (t) => {
	const setup = await fixture(t), cli = run(t, setup, "tty", [...args, "--config", setup.config]);
	await cli.wait((text) => text.includes("you> "));
	cli.child.stdin.write("/quit\n");
	assert.deepEqual(await cli.closed, [0, null], cli.stderr());
	assert.deepEqual(cli.stdout().match(/\x1b\]7501;[^\x1b]*\x1b\\/g), ["\x1b]7501;state=idle:app=dchat\x1b\\"]);
	const pipe = run(t, setup, "pipe", [...args, "--config", setup.config]); pipe.child.stdin.end();
	assert.deepEqual(await pipe.closed, [2, null]); assert.equal(pipe.stdout().includes("\x1b]7501;"), false);
});

test("batch ask in a mocked TTY never emits Core status", { timeout: 15_000 }, async (t) => {
	const setup = await fixture(t), cli = run(t, setup, "tty", ["ask", "offline fixture", "--config", setup.config]);
	cli.child.stdin.end(); assert.deepEqual(await cli.closed, [0, null], cli.stderr()); assert.equal(cli.stdout().includes("\x1b]7501;"), false);
});

test("ACP serve in a mocked TTY keeps JSON-RPC stdout free of OSC", { timeout: 15_000 }, async (t) => {
	const setup = await fixture(t), cli = run(t, setup, "tty", ["acp", "serve", "--sessions-dir", join(setup.dir, "sessions"), "--config", setup.config, "--no-mcp"]);
	cli.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } }) + "\n");
	await cli.wait((text) => text.includes('"id":1'));
	cli.child.stdin.end(); assert.deepEqual(await cli.closed, [0, null], cli.stderr());
	const frames = cli.stdout().trim().split("\n").map((line) => JSON.parse(line));
	assert.equal(frames.length, 1); assert.equal(frames[0].jsonrpc, "2.0"); assert.equal(frames[0].error, undefined);
	assert.equal(cli.stdout().includes("\x1b]7501;"), false);
});

test("ACP relay in a mocked TTY forwards ONLY owner JSON-RPC bytes", { timeout: 15_000 }, async (t) => {
	const setup = await fixture(t); writeFileSync(setup.store, "fixture endpoint identity only");
	const endpoint = ownerAddress(setup.store, setup.ipc);
	const reply = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }) + "\n";
	const owner = createServer((socket) => { socket.once("data", () => socket.end(reply)); });
	await new Promise<void>((resolve) => owner.listen(endpoint, resolve)); chmodSync(endpoint, 0o600);
	t.after(() => new Promise<void>((resolve) => owner.close(() => resolve())));
	const cli = run(t, setup, "tty", ["acp", "--endpoint", endpoint]);
	cli.child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } }) + "\n");
	assert.deepEqual(await cli.closed, [0, null], cli.stderr()); assert.equal(cli.stdout(), reply);
});
