import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const npmRegistry = "--registry=https://registry.npmjs.org";
const name = "durable-chat";
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const query = (command, args) => execFileSync(command, args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
const git = (...args) => query("git", args);
const npm = (args, env = process.env) => execFileSync("npm", args, { cwd: root, env, stdio: "inherit" });
const npmQuery = (...args) => query("npm", [...args, npmRegistry, "--prefer-online"]);
const digest = (file, algorithm, encoding) => createHash(algorithm).update(readFileSync(file)).digest(encoding);
const integrity = (file) => `sha512-${digest(file, "sha512", "base64")}`;
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function releaseSource() {
	if (git("status", "--porcelain", "--untracked-files=all")) throw new Error("Commit your changes and use a clean checkout before releasing.");
	const origin = git("remote", "get-url", "origin");
	if (!/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)thorinside\/durable-chat(?:\.git)?$/.test(origin)) {
		throw new Error("Release only from a clean clone of the public thorinside/durable-chat repository.");
	}
	const pkg = readJson(join(root, "package.json"));
	const lock = readJson(join(root, "package-lock.json"));
	if (pkg.name !== name || !stable.test(pkg.version) || lock.version !== pkg.version || lock.packages?.[""]?.version !== pkg.version) {
		throw new Error("package.json and package-lock.json must agree on a stable durable-chat version.");
	}
	return { commit: git("rev-parse", "HEAD"), version: pkg.version, filename: `${name}-${pkg.version}.tgz` };
}

function checkRegistry(version) {
	const current = JSON.parse(npmQuery("view", name, "name", "version", "versions", "maintainers", "--json"));
	if (current.name !== name || !Array.isArray(current.versions) || !Array.isArray(current.maintainers) || !stable.test(current.version)) {
		throw new Error(`Could not verify the existing ${name} package on npm.`);
	}
	if (current.versions.includes(version)) throw new Error(`${name}@${version} is already on npm; released versions are immutable.`);
	const latest = current.version.split(".").map(BigInt);
	const firstDifference = version.split(".").map((part, i) => BigInt(part) - latest[i]).find((n) => n !== 0n);
	if (firstDifference === undefined || firstDifference < 0n) throw new Error(`${version} must be newer than npm's latest (${current.version}).`);
	return current.maintainers;
}

function prepare(source) {
	checkRegistry(source.version);
	const dir = mkdtempSync(join(tmpdir(), `${name}-${source.version}-`));
	npm(["ci", "--ignore-scripts"]);
	npm(["run", "check"]);
	npm(["test"]);
	npm(["run", "test:package"], { ...process.env, DCHAT_PACKAGE_OUTPUT_DIR: dir });
	if (releaseSource().commit !== source.commit) throw new Error("HEAD changed during release verification; prepare again.");
	const archive = join(dir, source.filename);
	writeFileSync(join(dir, "release.json"), `${JSON.stringify({ ...source, integrity: integrity(archive) }, null, 2)}\n`);
	writeFileSync(join(dir, "SHA256SUMS"), `${digest(archive, "sha256", "hex")}  ${source.filename}\n`);
	console.log(`\nPrepared (not published): ${archive}\nReview the tarball and release CI, then run:\n  npm run release:npm -- publish ${JSON.stringify(dir)}`);
}

async function publish(source, path) {
	const dir = resolve(path);
	const receipt = readJson(join(dir, "release.json"));
	const archive = join(dir, source.filename);
	if (receipt.commit !== source.commit || receipt.version !== source.version || receipt.filename !== source.filename || receipt.integrity !== integrity(archive)) {
		throw new Error("The prepared archive or checkout changed. Run the prepare step again.");
	}
	const maintainers = checkRegistry(source.version);
	const account = npmQuery("whoami");
	if (!maintainers.some((maintainer) => (typeof maintainer === "string" ? maintainer.split(/\s/)[0] : maintainer?.name) === account)) {
		throw new Error(`npm user ${account} is not listed as a maintainer of ${name}.`);
	}
	npm(["publish", archive, "--access", "public", "--tag", "latest", "--ignore-scripts", npmRegistry]);
	const spec = `${name}@${source.version}`;
	for (let attempt = 0; attempt < 5; attempt++) {
		let published;
		try { published = npmQuery("view", spec, "dist.integrity"); } catch { /* The registry may take a moment to serve the version. */ }
		if (published === receipt.integrity) {
			console.log(`Verified ${spec} on npm: ${published}`);
			return;
		}
		if (published) throw new Error(`Registry integrity does not match the tested archive for ${spec}.`);
		if (attempt < 4) await delay(2000);
	}
	throw new Error(`npm publish finished, but ${spec} could not be verified yet. Check npm before retrying.`);
}

try {
	const [command = "prepare", path, ...extra] = process.argv.slice(2);
	if (command === "--help" && !path) console.log("Usage: npm run release:npm -- prepare | publish <prepared-directory>");
	else if (command === "prepare" && !path && !extra.length) prepare(releaseSource());
	else if (command === "publish" && path && !extra.length) await publish(releaseSource(), path);
	else throw new Error("Usage: npm run release:npm -- prepare | publish <prepared-directory>");
} catch (error) {
	console.error(`Release stopped: ${error.message}`);
	process.exitCode = 1;
}
