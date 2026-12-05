import assert from "node:assert/strict";
import fs, { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { coreTerminalEnvironment, createCoreReporter, createTerminalStatusReporter } from "../src/herdr-core.ts";
import { projectHostEnvironment } from "../src/project-host.ts";
import { flush, mainFixture, view } from "./fixtures/main-status.ts";

async function fixture(t: TestContext) {
	const dir = realpathSync(mkdtempSync("/tmp/dhc-")), socket = join(dir, "core.sock");
	chmodSync(dir, 0o700);
	const server = createServer(() => assert.fail("status must never connect to the Core socket"));
	await new Promise<void>((resolve) => server.listen(socket, resolve)); chmodSync(socket, 0o600);
	t.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); });
	const env = { HC_TERMINAL_ID: "t9z", HC_TERMINAL_SOCKET: socket };
	return { dir, socket, env };
}

test("Core emits EXACT whole frames for Main only, ignores job activity, and never clears foreign records", async (t) => {
	const { env } = await fixture(t), bytes: string[] = [];
	const reporter = createCoreReporter(env, { isTTY: true }, { isTTY: true, write(data) { bytes.push(data); } })!;
	assert.ok(reporter);
	const main = mainFixture(); const detach = await reporter.watch(main.runtime); await flush();
	main.emit(view(false, true)); await flush();
	main.emit(view(true)); await flush(); main.emit(view(true, true)); await flush();
	main.emit(view()); await flush(); detach?.();
	await reporter.close(); await reporter.close(); main.emit(view(true)); await flush();
	assert.deepEqual(bytes, ["\x1b]7501;state=idle:app=dchat\x1b\\", "\x1b]7501;state=working:app=dchat\x1b\\", "\x1b]7501;state=idle:app=dchat\x1b\\"]);
	// Root clear is not scoped by app=dchat, and deletes ALL children. No exclusive ownership proof
	// is available without querying the daemon (and even a query would race), so it is never sent.
	assert.equal(bytes.includes("\x1b]7501;state=clear\x1b\\"), false);
	assert.equal(main.detaches(), 1);
});

test("Core needs validated terminal context AND TTY stdin/stdout, never a brand or endpoint selector", async (t) => {
	const { dir, env, socket } = await fixture(t);
	let writes = 0;
	const output = { isTTY: true, write() { writes++; } };
	for (const input of [{}, { isTTY: false }]) assert.equal(createCoreReporter(env, input, output), undefined);
	assert.equal(createCoreReporter(env, { isTTY: true }, { ...output, isTTY: false }), undefined);
	assert.equal(createCoreReporter({ TERM_PROGRAM: "herdr-core", HC_SOCKET: socket, HC_SESSION: "default" }, { isTTY: true }, output), undefined);
	assert.equal(coreTerminalEnvironment({ HC_TERMINAL_ID: "t1" }), undefined);
	writeFileSync(join(dir, "file"), "not a socket"); symlinkSync(socket, join(dir, "link"));
	for (const change of [
		{ HC_TERMINAL_ID: "" }, { HC_TERMINAL_ID: "t0" }, { HC_TERMINAL_ID: "t1:app=foreign" },
		{ HC_TERMINAL_ID: "t1\x1b\\" }, { HC_TERMINAL_ID: "foreign/t1" }, { HC_TERMINAL_ID: "t1a" },
		{ HC_TERMINAL_SOCKET: "relative.sock" }, { HC_TERMINAL_SOCKET: socket + "\n" },
		{ HC_TERMINAL_SOCKET: join(dir, "missing") }, { HC_TERMINAL_SOCKET: join(dir, "file") }, { HC_TERMINAL_SOCKET: join(dir, "link") },
	]) assert.equal(createCoreReporter({ ...env, ...change }, { isTTY: true }, output), undefined);
	chmodSync(socket, 0o622); assert.equal(coreTerminalEnvironment(env), undefined); chmodSync(socket, 0o600);
	chmodSync(dir, 0o777); assert.equal(coreTerminalEnvironment(env), undefined); chmodSync(dir, 0o700);
	const lstat = fs.lstatSync;
	const mock = t.mock.method(fs, "lstatSync", ((path: fs.PathLike, ...args: unknown[]) => {
		const info = (lstat as any)(path, ...args);
		return path === socket ? Object.assign(Object.create(info), { uid: process.getuid!() + 1 }) : info;
	}) as typeof fs.lstatSync);
	syncBuiltinESMExports();
	try { assert.equal(coreTerminalEnvironment(env), undefined, "foreign-owned socket cannot grant a reporting context"); }
	finally { mock.mock.restore(); syncBuiltinESMExports(); }
	assert.deepEqual(coreTerminalEnvironment(env), env); assert.equal(writes, 0);
});

test("authoritative Core PTY wins over both envs, ignores CLI endpoint selectors, and never executes legacy CLI", async (t) => {
	const { dir, env, socket } = await fixture(t), bytes: string[] = [];
	const binary = join(dir, "legacy"), log = join(dir, "executed");
	writeFileSync(binary, `#!/bin/sh\ntouch '${log}'\n`, { mode: 0o700 });
	const both = { ...env, HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_SOCKET_PATH: socket, HERDR_BIN_PATH: binary,
		HC_SOCKET: "/foreign-cli-selector.sock", HC_SESSION: "unrelated", TERM_PROGRAM: "not-a-selection-signal", PRIVATE_TEXT: "never-emit" };
	const reporter = createTerminalStatusReporter(both, { isTTY: true }, { isTTY: true, write(data) { bytes.push(data); } })!;
	await reporter.watch(mainFixture().runtime); await flush(); await reporter.close();
	assert.deepEqual(bytes, ["\x1b]7501;state=idle:app=dchat\x1b\\"]); assert.equal(existsSync(log), false);
	const fallback = createTerminalStatusReporter({ ...both, HC_TERMINAL_ID: "invalid" }, { isTTY: true }, { isTTY: true, write() { assert.fail("legacy must not emit OSC"); } })!;
	await fallback.watch(mainFixture().runtime); await fallback.close(); assert.equal(existsSync(log), true);
	rmSync(log);
	const headless = createTerminalStatusReporter(both, { isTTY: false }, { isTTY: false, write() { assert.fail("headless must not emit OSC"); } })!;
	await headless.watch(mainFixture().runtime); await headless.close(); assert.equal(existsSync(log), true, "both envs without a Core PTY retain legacy reporting");
	assert.equal(createTerminalStatusReporter(env, { isTTY: false }, { isTTY: false, write() { assert.fail("no Core PTY"); } }), undefined);
});

test("receipt-host telemetry context stays separate from runtime/auth/config discovery, even with explicit auth allowlisting", async (t) => {
	const { env } = await fixture(t);
	const input = { ...env, HC_SOCKET: "/do-not-connect", HC_SESSION: "not-auth", HC_UNKNOWN: "do-not-forward", HOME: "/fixture/home", TARGET_AUTH: "fixture-target-auth" };
	assert.deepEqual(coreTerminalEnvironment(input), env);
	assert.deepEqual(projectHostEnvironment(input, Object.keys(input)), { HOME: input.HOME, TARGET_AUTH: input.TARGET_AUTH });
	assert.deepEqual(coreTerminalEnvironment(input), env, "sanitization must not mutate captured reporting context");
});

test("Core output failure is optional and never triggers cleanup writes", async (t) => {
	const { env } = await fixture(t);
	let writes = 0;
	const reporter = createCoreReporter(env, { isTTY: true }, { isTTY: true, write() { writes++; throw new Error("closed PTY"); } })!;
	await reporter.watch(mainFixture().runtime); await flush(); await reporter.close(); assert.equal(writes, 1);
});
