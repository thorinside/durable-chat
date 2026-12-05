// Mocked TTY flags on pipes, never a user's terminal. All configuration comes from the caller's fixture.
const [presentation, ...args] = process.argv.slice(2);
if (presentation === "tty") {
	Object.defineProperty(process.stdin, "isTTY", { value: true });
	Object.defineProperty(process.stdout, "isTTY", { value: true });
	Object.assign(process.stdout, { columns: 80, rows: 24 });
	process.stdin.setRawMode = () => process.stdin;
}
process.argv = [process.execPath, new URL("../../src/cli.ts", import.meta.url).pathname, ...args];
await import("../../src/cli.ts");
