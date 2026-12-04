import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { closeRuntimeResources, projectHostShutdown } from "../src/project-host-shutdown.ts";

test("seal SDK before closing owned transports; MCP closure unblocks the join without durable abort", async () => {
	const order: string[] = []; let unblock!: () => void;
	const joined = new Promise<void>((r) => { unblock = r; });
	await closeRuntimeResources({ acp: async () => { order.push("acp"); },
		harness: () => { order.push("seal"); return joined; },
		mcp: async () => { order.push("mcp"); unblock(); }, codemode: async () => { order.push("codemode"); } });
	assert.deepEqual(order, ["acp", "seal", "mcp", "codemode"]);
});
test("normal close never arms force-exit or signals another process", async () => {
	const s = projectHostShutdown({ stop: () => assert.fail(), close: async () => {}, exit: () => assert.fail(), report: () => assert.fail() });
	await s.finish();
});
for (const hung of [false, true]) test(`explicit signal stops follow immediately and bounds ${hung ? "hung" : "cooperative"} cleanup`, { timeout: 3000 }, async () => {
	const module = fileURLToPath(new URL("../src/project-host-shutdown.ts", import.meta.url));
	const code = `import {projectHostShutdown} from ${JSON.stringify(module)};
const s=projectHostShutdown({stop:()=>console.log('STOP'), close:()=>${hung ? "new Promise(()=>{})" : "Promise.resolve()"}, graceMs:100, exit:c=>process.exit(c), report:e=>console.log(JSON.stringify(e))});
process.on('SIGTERM',()=>{s.request('SIGTERM');${hung ? "" : "void s.finish();"}});console.log('READY');setInterval(()=>{},1000);`;
	const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
	let output = ""; child.stdout.on("data", b => { output += b; });
	const exited = once(child, "exit");
	try { await once(child.stdout, "data"); child.kill("SIGTERM");
		assert.deepEqual(await exited, [hung ? 1 : 0, null]); assert.match(output, /STOP/);
		assert.equal(output.includes('"reason":"shutdownDeadlineExceeded"'), hung);
	} finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }
});
