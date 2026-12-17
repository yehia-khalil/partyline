#!/usr/bin/env node
/**
 * Installs the partyline guard hook for Claude Code or Codex CLI.
 *   node hooks/install.mjs --codex TEAM URL   connect a team and install Codex hooks
 *   node hooks/install.mjs --codex [--uninstall]   refresh or remove Codex hooks
 *
 *   node hooks/install.mjs [settings.json ...]          install (default: $CLAUDE_CONFIG_DIR or ~/.claude)
 *   node hooks/install.mjs --uninstall [settings.json ...]
 *
 * The hook is copied to <config dir>/partyline/room-guard.mjs and the settings point
 * there, so moving or deleting this clone can't switch the guard off. Rerun it after
 * pulling to update the copy.
 *
 * Weights live in <config dir>/partyline/weights.json. A missing file gets the defaults.
 * A file still equal to defaults this installer shipped before gets the new defaults; a
 * file with the operator's own edits is left alone.
 *
 * Safe to rerun: it replaces its own entries and leaves every other hook alone.
 * A backup of each settings file is written next to it first.
 *
 * Every file this installs is written to a fresh temp name next to it and renamed into place,
 * never opened at its final path: a symlink planted at that path is refused rather than
 * followed, and a reader never sees a half-written file.
 */
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
if (args.length === 2 && args[0] === "--uninstall" && args[1] === "--codex") args.reverse();
const codex = args[0] === "--codex";
const uninstall = codex ? args.length === 2 && args[1] === "--uninstall" : args.includes("--uninstall");
const files = codex ? args.slice(1) : args.filter((arg) => arg !== "--uninstall");
const configDir = codex
	? resolve(process.env.CODEX_HOME || join(homedir(), ".codex"))
	: process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const stateDir = join(configDir, "partyline");
const guard = join(stateDir, "room-guard.mjs");
const targets = codex
	? [join(configDir, "hooks.json")]
	: files.length
		? files.map((file) => resolve(file))
		: [join(configDir, "settings.json")];
const codexPrefix = "node '" + guard.replaceAll("'", "'\\''") + "' --codex ";
function isCodexHook(hook) {
	return (
		hook.type === "command" &&
		typeof hook.command === "string" &&
		hook.command.startsWith(codexPrefix) &&
		hook.command
			.slice(codexPrefix.length)
			.split(" ")
			.every((name) => /^partyline-[a-z0-9-]{1,32}$/.test(name))
	);
}

let command = `node ${JSON.stringify(guard)}`;
if (codex && !uninstall) {
	mkdirSync(configDir, { recursive: true });
	refuseSymlink(targets[0]);
	const { connect } = await import("./codex-install.mjs");
	const names = connect(files);
	command = codexPrefix + names.join(" ");
}

const entries = {
	PreToolUse: { matcher: codex ? ".*" : "*", hooks: [{ type: "command", command, timeout: 10 }] },
	PostToolUse: { matcher: "^mcp__.+__.+$", hooks: [{ type: "command", command, timeout: 10 }] },
	UserPromptSubmit: { hooks: [{ type: "command", command, timeout: 10 }] },
};

const isOurs = (group) => (group.hooks ?? []).some((hook) => String(hook.command ?? "").includes("room-guard.mjs"));

/** The file's content, or undefined if it doesn't exist. Never follows a symlink's content blindly. */
function readIfExists(path) {
	try {
		return readFileSync(path);
	} catch (error) {
		if (error.code === "ENOENT") {
			return undefined;
		}
		throw error;
	}
}

/** Throws if path exists and is a symlink: this installer never writes through one. */
function refuseSymlink(path) {
	let stat;
	try {
		stat = lstatSync(path);
	} catch {
		return;
	}
	if (stat.isSymbolicLink()) {
		throw new Error(`Refusing to write ${path}: it is a symlink`);
	}
}

/** Writes content to path by renaming a fresh temp file into place, so the write is atomic and
 *  never opens path itself (a symlink there is refused, not followed). */
function atomicWrite(path, content) {
	refuseSymlink(path);
	const tmp = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
	writeFileSync(tmp, content);
	renameSync(tmp, path);
}

for (const target of targets) {
	const existing = readIfExists(target);
	const settings = existing === undefined ? {} : JSON.parse(existing);
	if (existing !== undefined) {
		atomicWrite(`${target}.bak-partyline`, existing);
	}

	settings.hooks ??= {};
	for (const [event, entry] of Object.entries(entries)) {
		const groups = settings.hooks[event] ?? [];
		const kept = codex
			? groups.flatMap((group) => {
					const hooks = group.hooks.filter((h) => !isCodexHook(h));
					return hooks.length ? [{ ...group, hooks }] : [];
				})
			: groups.filter((group) => !isOurs(group));
		settings.hooks[event] = uninstall ? kept : [...kept, entry];
		if (settings.hooks[event].length === 0) {
			delete settings.hooks[event];
		}
	}

	mkdirSync(dirname(target), { recursive: true });
	atomicWrite(target, `${JSON.stringify(settings, null, 2)}\n`);
	console.log(`${uninstall ? "Removed from" : "Installed in"} ${target}`);
}

if (uninstall) {
	rmSync(guard, { force: true });
	if (codex) rmSync(join(stateDir, "codex.mjs"), { force: true });
} else {
	mkdirSync(stateDir, { recursive: true });
	if (codex) atomicWrite(join(stateDir, "codex.mjs"), readFileSync(join(here, "codex.mjs")));
	atomicWrite(guard, readFileSync(join(here, "room-guard.mjs")));
	console.log(`Guard copied to ${guard}`);
	installWeights();
	if (codex) console.log("Restart Codex and review the Partyline hooks with /hooks before reading a room.");
}

/** Parses JSON, or returns undefined when it isn't. */
function parse(text) {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/**
 * Every set of defaults this installer has shipped: the one it last installed here, and
 * each version of hooks/weights.json in this clone's git history.
 */
function shippedDefaults() {
	const shipped = [];
	const recorded = readIfExists(join(stateDir, "weights.default.json"));
	if (recorded !== undefined) {
		shipped.push(parse(recorded.toString("utf8")));
	}
	const history = spawnSync("git", ["log", "--format=%H", "--", "weights.json"], { cwd: here, encoding: "utf8" });
	for (const commit of history.status === 0 ? history.stdout.split("\n").filter(Boolean) : []) {
		const old = spawnSync("git", ["show", `${commit}:./weights.json`], { cwd: here, encoding: "utf8" });
		if (old.status === 0) {
			shipped.push(parse(old.stdout));
		}
	}

	return shipped.filter(Boolean).map((weights) => JSON.stringify(weights));
}

function installWeights() {
	const weights = join(stateDir, "weights.json");
	const defaults = readFileSync(join(here, "weights.json"), "utf8");
	const existing = readIfExists(weights);
	const current = existing === undefined ? undefined : parse(existing.toString("utf8"));

	if (existing === undefined) {
		atomicWrite(weights, defaults);
		console.log(`Default weights copied to ${weights}; edit that file to change them.`);
	} else if (JSON.stringify(current) === JSON.stringify(parse(defaults))) {
		// Already the current defaults.
	} else if (current && shippedDefaults().includes(JSON.stringify(current))) {
		atomicWrite(`${weights}.bak-partyline`, existing);
		atomicWrite(weights, defaults);
		console.log(`Updated ${weights} to the new defaults (it had no edits of yours; backup next to it).`);
	} else {
		console.log(
			`Kept ${weights}: it has your own edits. Compare it with ${join(here, "weights.json")} for new defaults.`,
		);
	}

	atomicWrite(join(stateDir, "weights.default.json"), defaults);
}
