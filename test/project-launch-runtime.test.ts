import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(new URL("./fixtures/project-launch-entry.ts", import.meta.url));
test("an actually exposed background agent uses its owning runtime's Main without widening Root tools", { timeout: 15_000 }, (t) => {
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "project-launch-runtime-")));
	const home = join(directory, "home"), ipc = mkdtempSync("/tmp/dc-");
	for (const path of [home, ipc]) mkdirSync(path, { recursive: true, mode: 0o700 });
	t.after(() => { rmSync(ipc, { recursive: true, force: true }); rmSync(directory, { recursive: true, force: true }); });
	const result = spawnSync(process.execPath, [fixture, "agent", directory], {
		cwd: directory, env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), DCHAT_IPC_DIR: ipc },
		encoding: "utf8", timeout: 12_000,
	});
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /actual runtime project launch passed/);
});
