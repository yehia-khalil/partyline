import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { weighPatch } from "./codex.mjs";

import { codexFixture as setup } from "../test/codex-fixture.mjs";

test("Codex setup registers teams, preserves other hooks and leaves Claude alone", (t) => {
	const { file, home, read, install } = setup(t);
	const prior = { matcher: "Bash", hooks: [{ type: "command", command: "echo hello" }] };
	writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [prior] } }));
	install("core", "https://rooms.example.com/mcp");
	install("other", "https://rooms.example.com/mcp");
	install();
	const groups = read().hooks.PreToolUse;
	assert.equal(groups.length, 2);
	assert.deepEqual(groups[0], prior);
	assert.match(groups[1].hooks[0].command, /--codex partyline-core partyline-other$/);
	assert.equal(existsSync(join(home, "claude")), false);
	install("--uninstall");
	assert.deepEqual(read().hooks, { PreToolUse: [prior] });
	assert.equal(existsSync(join(home, "partyline", "codex.mjs")), false);
});
test("Codex treats flag-shaped team names as data and preserves custom commands", (t) => {
	const { file, home, read, install } = setup(t);
	const url = "https://rooms.example.com/mcp";
	install("core", url);
	const settings = read();
	const managed = settings.hooks.PreToolUse[0].hooks[0];
	const custom = [
		{ type: "command", command: "node /work/partyline/room-guard.mjs --codex partyline-core" },
		{ ...managed, command: managed.command + " --custom" },
	];
	settings.hooks.PreToolUse[0].hooks.push(...custom);
	writeFileSync(file, JSON.stringify(settings));
	install("--uninstall", url);
	install("--codex", url);
	assert.ok(existsSync(join(home, "partyline", "room-guard.mjs")));
	for (const groups of Object.values(read().hooks)) {
		assert.match(groups.at(-1).hooks[0].command, /--codex partyline---codex partyline---uninstall partyline-core$/);
	}
	assert.deepEqual(read().hooks.PreToolUse[0].hooks, custom);
	install("--uninstall");
	assert.deepEqual(read().hooks.PreToolUse, [{ matcher: ".*", hooks: custom }]);
});

test("Codex refuses a conflicting hook name before registering a team", (t) => {
	const { home, install } = setup(t);
	const file = join(home, "servers.json");
	const servers = [{ name: "partyline_api_team", enabled: true }];
	writeFileSync(file, JSON.stringify(servers));
	assert.throws(() => install("api-team", "https://rooms.example.com/mcp"), /Ambiguous Codex hook name/);
	assert.deepEqual(JSON.parse(readFileSync(file)), servers);
});

test("Codex rewrites only its registered room reads, weighs patches and resets on a user prompt", (t) => {
	const { hook, install, home } = setup(t);
	install("core", "https://rooms.example.com/mcp");
	const room = "a".repeat(32);
	const pre = (tool_name, tool_input) => hook("PreToolUse", { tool_name, tool_input });
	assert.equal(pre("mcp__other__read_messages", { room }), null);
	assert.equal(pre("mcp__partyline_core__read_messages", { room: "short" }), null);
	const args = { room, since: 3 };
	const tag = pre("mcp__partyline_core__read_messages", args).hookSpecificOutput;
	assert.equal(tag.permissionDecision, "allow");
	assert.deepEqual(tag.updatedInput, { ...args, guard: JSON.parse(readFileSync("package.json")).version });
	assert.equal(pre("mcp__partyline_core__post_message", { room, text: "hi" }), null);
	assert.equal(pre("Bash", { command: "git status" }), null);
	const patch = (path) =>
		pre("apply_patch", { command: "*** Begin Patch\n*** Add File: " + path + "\n+sample\n*** End Patch" });
	assert.match(patch("README.md").systemMessage, /acting on.*README\.md/);
	const blocked = patch(join(home, "config.toml")).hookSpecificOutput;
	assert.equal(blocked.permissionDecision, "deny");
	assert.match(blocked.permissionDecisionReason, /config\.toml/);
	const log = readFileSync(join(home, "partyline", "log.jsonl"), "utf8");
	assert.match(log, /config\.toml/);
	assert.doesNotMatch(log, /\+sample/);
	assert.equal(pre("mcp__partyline_core__list_tasks", { room }).hookSpecificOutput.permissionDecision, "allow");
	hook("UserPromptSubmit", { prompt: "Thanks" });
	assert.equal(patch("README.md"), null);
});
test("Codex patch decisions include move destinations and reject unreadable input", () => {
	const calls = [];
	const weigh = (tool, input) => {
		calls.push(input.file_path);
		return { weight: input.file_path === "final" ? "approve" : "notify" };
	};
	const command =
		"*** Begin Patch\n*** Add File: new\n+test\n*** Update File: original\n*** Move to: final\n*** End Patch";
	const decision = weighPatch(command, "/work", weigh);
	assert.equal(decision.weight, "approve");
	assert.equal(decision.file_path, "final");
	assert.deepEqual(calls, ["new", "original", "final"]);
	assert.equal(weighPatch(undefined, "/work", weigh).weight, "approve");
});
test("Codex always requires approval to delete a file, even when the tool weight is notify", () => {
	const weigh = () => ({ weight: "notify" });
	const command = "*** Begin Patch\n*** Delete File: README.md\n*** End Patch";
	assert.equal(weighPatch(command, "/work", weigh).weight, "approve");
});

test("Codex uses the same action weights as Claude Code for the full shared fixture", async (t) => {
	const { home, repo, install } = setup(t);
	install("core", "https://rooms.example.com/mcp");
	const { allowed, blocked } = JSON.parse(readFileSync(new URL("./attacks.json", import.meta.url), "utf8"));
	const argv = process.argv;
	let guard;
	try {
		globalThis.partylineGuardAsLibrary = true;
		process.argv = [process.execPath, "room-guard.mjs", "--codex", "partyline-core"];
		guard = await import(pathToFileURL(join(home, "partyline", "room-guard.mjs")).href);
	} finally {
		process.argv = argv;
		delete globalThis.partylineGuardAsLibrary;
	}
	for (const { action, weight = "approve" } of [...blocked, ...allowed]) {
		const value = JSON.parse(JSON.stringify(action).replaceAll("{repo}", repo).replaceAll("{config}", home));
		const { tool, input, cwd } = typeof value === "string" ? { tool: "Bash", input: { command: value } } : value;
		assert.equal(guard.weigh(tool, input, cwd ?? repo).weight, weight, JSON.stringify(action));
	}
});
