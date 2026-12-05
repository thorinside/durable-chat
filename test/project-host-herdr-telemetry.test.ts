import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectHerdrEnvironment } from "../src/project-host.ts";

test("the launcher's herdr binary under a group-writable prefix reports; a world-writable one is skipped but pane telemetry stays", async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "herdr-telemetry-")));
	chmodSync(dir, 0o700);
	const server = createServer(), socket = join(dir, "herdr.sock");
	t.after(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(dir, { recursive: true, force: true });
	});
	await new Promise<void>((resolve) => server.listen(socket, resolve));
	chmodSync(socket, 0o600);
	const shared = join(dir, "shared-bin");
	mkdirSync(shared, { mode: 0o700 });
	chmodSync(shared, 0o775); // e.g. a Homebrew Cellar writable by the admin group.
	const bin = join(shared, "herdr");
	writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	const diagnostics = t.mock.method(process.stderr, "write", () => true);
	const env = { HERDR_ENV: "1", HERDR_PANE_ID: "wN:p1", HERDR_SOCKET_PATH: socket, HERDR_BIN_PATH: bin, PATH: "/usr/bin:/bin" };

	assert.deepEqual(projectHerdrEnvironment(env), { ...env, HERDR_BIN_PATH: realpathSync(bin) });
	assert.equal(diagnostics.mock.callCount(), 0);

	chmodSync(shared, 0o777);
	assert.deepEqual(projectHerdrEnvironment(env), { HERDR_ENV: "1", HERDR_PANE_ID: "wN:p1", HERDR_SOCKET_PATH: socket, PATH: "/usr/bin:/bin" });
	assert.equal(diagnostics.mock.callCount(), 1);
	assert.match(String(diagnostics.mock.calls[0]!.arguments[0]), /skips HERDR_BIN_PATH: its directory is writable by other users/);

	chmodSync(shared, 0o755);
	assert.equal(projectHerdrEnvironment(env)!.HERDR_BIN_PATH, realpathSync(bin));
	assert.equal(diagnostics.mock.callCount(), 1);
	diagnostics.mock.restore();
});
