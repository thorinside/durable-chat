import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CURSOR_MARKER, TuiAltScreen, stripTerminalSequences, visibleWidth, type Terminal } from "@earendil-works/pi-tui";
import { ROOT_CONVERSATION_ID, type EntryRecord } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { openRuntime } from "../src/harness.ts";
import { createJobInCommit, jobOptionsOf } from "../src/jobs.ts";
import { Dashboard } from "../src/tui/app.ts";
import { ACCENT, GREEN, bold, dim, fg, formatEntryLines, formatLive } from "../src/tui/format.ts";
import { TranscriptSelection } from "../src/tui/selection.ts";

// Interpret the SGR state at actual glyphs, not the presence/order of escapes.
// No terminal queries, OS appearance, clipboard, or personal config are involved.
function cells(line: string, defaults: { fg: string; bg: string }) {
	let foreground = defaults.fg, background = defaults.bg, inverse = false;
	const result: { char: string; fg: string; bg: string; inverse: boolean }[] = [];
	line = line.replaceAll(CURSOR_MARKER, "").replace(/\x1b[_\]][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
	for (const match of line.matchAll(/\x1b\[([0-9;]*)m|([^\x1b]+)/g)) {
		if (match[1] === undefined) {
			for (const char of match[2]!) result.push({ char, fg: inverse ? background : foreground, bg: inverse ? foreground : background, inverse });
			continue;
		}
		const codes = (match[1] || "0").split(";").map(Number);
		for (let i = 0; i < codes.length; i++) {
			const code = codes[i]!;
			if (code === 0) { foreground = defaults.fg; background = defaults.bg; inverse = false; }
			else if (code === 39) foreground = defaults.fg;
			else if (code === 49) background = defaults.bg;
			else if (code === 7) inverse = true;
			else if (code === 27) inverse = false;
			else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) foreground = `ansi:${code}`;
			else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) background = `ansi:${code}`;
			else if ((code === 38 || code === 48) && codes[i + 1] === 2) {
				const color = `rgb:${codes.slice(i + 2, i + 5).join(",")}`;
				if (code === 38) foreground = color;
				else background = color;
				i += 4;
			} else if ((code === 38 || code === 48) && codes[i + 1] === 5) {
				const color = `indexed:${codes[i + 2]}`;
				if (code === 38) foreground = color;
				else background = color;
				i += 2;
			}
		}
	}
	return result;
}

const profiles = [
	{ fg: "#111111", bg: "#ffffff" }, // light terminal, regardless of OS appearance
	{ fg: "#eeeeee", bg: "#111111" },
];

function assertNativeText(line: string, text: string) {
	assert.ok(line, `no rendered line for ${text}`);
	for (const profile of profiles) {
		const rendered = cells(line, profile);
		const start = rendered.map((cell) => cell.char).join("").indexOf(text);
		assert.ok(start >= 0, `missing ${text}`);
		for (const cell of rendered.slice(start, start + text.length)) {
			assert.equal(cell.fg, cell.inverse ? profile.bg : profile.fg, `${text}: foreground follows terminal`);
			assert.equal(cell.bg, cell.inverse ? profile.fg : profile.bg, `${text}: background follows terminal`);
		}
	}
}

function entry(kind: string, model: EntryRecord["model"]): EntryRecord {
	return { id: 1 as EntryRecord["id"], conversationId: ROOT_CONVERSATION_ID, kind, model };
}

test("prose, headings, fenced code and tool output inherit terminal colors while semantic accents remain", () => {
	const content = "# Heading\n\nPlain **strong** and *emphasis* after `inline` tail\n\n```ts\nconst value = 1;\n```";
	for (const kind of ["pi.assistant", "pi.user", "app.job-notice"]) {
		const model = kind === "pi.assistant" ? [fauxAssistantMessage([fauxText(content)])] : [{ role: "user" as const, content, timestamp: 0 }];
		const lines = formatEntryLines(entry(kind, model), { width: 80, toolsExpanded: false });
		for (const text of ["Heading", "Plain", "strong", "emphasis", "tail", "const value = 1;"]) {
			assertNativeText(lines.find((line) => stripTerminalSequences(line.text).includes(text))!.text, text);
		}
		assert.ok(lines.every((line) => visibleWidth(line.text) <= 80));
	}
	const live = formatLive({ generation: { message: { content: "Streaming **strong** tail" } } }, 80)[0]!;
	assertNativeText(live, "Streaming");
	assertNativeText(live, "tail");
	assert.equal(cells(live, profiles[0]!).find((cell) => cell.char === "a")!.fg, `indexed:${GREEN}`);
	const tool = formatEntryLines(entry("pi.tool-result", [{ role: "toolResult", toolCallId: "c", toolName: "bash", isError: false, timestamp: 0, content: [{ type: "text", text: "literal output" }] }]), { width: 80, toolsExpanded: true });
	assertNativeText(tool[1]!.text, "literal output");
	assertNativeText(bold("Title"), "Title");
	assertNativeText(dim("Secondary"), "Secondary");
	const nested = cells(bold(fg("accent", ACCENT)) + " tail", profiles[0]!);
	assert.equal(nested[0]!.fg, `indexed:${ACCENT}`);
	assert.equal(nested.at(-1)!.fg, profiles[0]!.fg, "semantic colors do not leak after their reset");
});

test("dashboard surfaces and edited multiline draft are native, including focus changes and resizes", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "dchat-theme-"));
	const configPath = join(dir, "config.yaml");
	writeFileSync(configPath, "provider: faux\nautoContinue: false\nmcp:\n  enabled: false\n");
	const runtime = await openRuntime({ configPath, storePath: join(dir, "store.sqlite"), withMcp: false });
	let width = 40;
	const terminal: Terminal = {
		start() {}, stop() {}, write() {}, get columns() { return width; }, rows: 24, kittyProtocolActive: false,
		moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {},
		setTitle() {}, setProgress() {}, setProgramStatus() {},
	};
	const ui = new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false });
	const dashboard = new Dashboard({ runtime, rows: () => 24, requestRender: () => ui.requestRender(), onQuit() {}, copySelection: async () => true });
	t.after(async () => { ui.stop(); await dashboard.stop(); await runtime.close(); rmSync(dir, { recursive: true, force: true }); });
	await runtime.root.commit((tx) => tx.appendEntry(runtime.root.id, { kind: "pi.assistant", model: [fauxAssistantMessage([fauxText("Native answer")])] }), runtime.context);
	const job = await runtime.root.commit((tx) => createJobInCommit(tx, "Native job brief", runtime.model, runtime.jobExtensions, runtime.cwd, jobOptionsOf(runtime.config)), runtime.context);
	await runtime.harness.waitForTask(job.taskId, runtime.context);
	await dashboard.start();
	ui.setLayoutRoot(dashboard);
	ui.setFocus(dashboard);
	ui.start();
	await dashboard.handleInput("\x1b[200~typed draft\nsecond line\x1b[201~");
	await dashboard.handleInput("\x01"); // Edit a pasted line without submitting it.
	await dashboard.handleInput("edited ");
	for (width of [40, 100, 160]) {
		for (let focus = 0; focus < 3; focus++) {
			ui.renderNow();
			const frame = ui.getScreenLines();
			if (width === 40 && focus === 0) assert.ok(frame.some((line) => cells(line, profiles[0]!).some((cell) => cell.inverse)), "mock terminal renders the draft cursor in reverse video");
			assert.equal(frame.length, 24);
			assert.ok(frame.every((line) => visibleWidth(line) === width));
			for (const text of ["typed draft", "edited second line", "TRANSCRIPT", ...(width >= 100 ? ["Native job brief"] : []), ...(width === 40 && focus === 0 ? ["Native answer"] : [])]) {
				assertNativeText(frame.find((line) => stripTerminalSequences(line).includes(text))!, text);
			}
			for (const profile of profiles) {
				for (const line of frame) {
					const rendered = cells(line + "END", profile);
					assert.ok(rendered.every((cell) => cell.inverse ? cell.fg === profile.bg && cell.bg === profile.fg : cell.bg === profile.bg), "only the cursor reverses native colors; no painted pane or composer surface");
					assert.equal(rendered.at(-1)!.fg, profile.fg, "row styles do not leak");
					assert.equal(rendered.at(-1)!.bg, profile.bg);
				}
			}
			await dashboard.handleInput("\t");
		}
	}
});

test("native code selection reverses profile colors and copies source only, without rails or ANSI", () => {
	const lines = formatEntryLines(entry("pi.assistant", [fauxAssistantMessage([fauxText("```ts\n  const value = 1;\n```\n\nFollowing prose")])]), { width: 60, toolsExpanded: false });
	const copied: string[] = [];
	const selection = new TranscriptSelection(async (text) => { copied.push(text); return "pending"; }, () => {}, () => {}, () => {});
	selection.update({ x: 0, y: 0, width: 60, lines: lines.map((line) => line.text), copyBounds: lines });
	const pointer = { button: "left" as const, shift: false, alt: false, ctrl: false };
	const row = lines.findIndex((line) => line.code);
	selection.handle({ ...pointer, type: "press", x: 0, y: row });
	selection.handle({ ...pointer, type: "drag", x: 59, y: row });
	for (const profile of profiles) {
		const highlighted = cells(selection.lines()[row]!, profile).filter((cell) => cell.char === "c");
		assert.ok(highlighted.length > 0);
		assert.ok(highlighted.every((cell) => cell.inverse && cell.fg === profile.bg && cell.bg === profile.fg));
	}
	selection.handle({ ...pointer, type: "release", x: 59, y: row });
	assert.deepEqual(copied, ["  const value = 1;"]);
	assert.equal(visibleWidth(selection.lines()[row]!), visibleWidth(lines[row]!.text));
});
