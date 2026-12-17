#!/usr/bin/env node
/**
 * partyline guard: a Claude Code or Codex hook that weighs actions taken while a session is
 * acting on instructions from a partyline room.
 *
 *   PostToolUse  (read_messages, list_tasks) → if the reply is a room's, remember that server
 *                                  as a room server and mark the session as instructed by a room
 *   UserPromptSubmit             → the operator spoke: clear the mark
 *   PreToolUse   (every tool)    → tag room reads with the guard's version; a board read marks
 *                                  the session at once; if marked, apply the action's weight:
 *                                    free    → run as usual
 *                                    notify  → run as usual, tell the operator
 *                                    approve → stop and ask the operator
 *
 * Weights come from <config dir>/partyline/weights.json, falling back to the copy
 * next to this script. They are local: nothing in a room can change them.
 *
 * Shell commands are weighed as they will really run on this machine: the operator's own
 * shell aliases (from the shell snapshot Claude Code runs Bash in) and git aliases are
 * expanded first, shell functions need approval, and so does anything not recognised.
 *
 * Some rules hold whatever the weights say, because a room must never be able to write
 * outside the project or run code through a "free" command: output redirections, writes
 * outside the project or into .git, git -c, unknown environment variables, and the Monitor
 * tool's command all get weighed here first. Nor may it read secrets or files outside the
 * project, or reach the network, so those need approval too.
 */
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TIERS = ["free", "notify", "approve"];

/**
 * The guard stamps this on every room read, so the server can tell the guard is running and
 * how old it is. It tracks the release: a test keeps it from falling behind package.json, so
 * the release commit bumps it. The server refuses reads stamped below its own minimum, which
 * rises only on a release that fixes a guard bypass.
 */
const GUARD_VERSION = "0.10.0";

/**
 * UserPromptSubmit also fires for turns no human started: background task and Monitor
 * notifications, scheduled tasks, messages from other sessions. Those must not lift the mark.
 */
const NOT_THE_OPERATOR = [
	/<task-notification/i,
	/\[partyline /,
	/<cross-session-message/i,
	/\[SYSTEM NOTIFICATION/i,
	/<system-reminder/i,
];
const codex = process.argv[2] === "--codex";
// Codex exposes partyline-api-team as mcp__partyline_api_team__<tool> in hook events.
const codexServers = codex ? process.argv.slice(3).map((name) => name.replaceAll("-", "_")) : [];
const configDir = codex
	? dirname(dirname(fileURLToPath(import.meta.url)))
	: process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const stateDir = join(configDir, "partyline");
const hooksDir = dirname(fileURLToPath(import.meta.url));

/** Tools that only read: touching the guard's own files with these is harmless. */
const READ_ONLY_TOOLS = new Set(["Read", "Grep", "Glob", "LS", "NotebookRead"]);

/** Tools that write to the path they're given. */
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** Tools that read the path or glob they're given. */
const READ_TOOLS = new Set(["Read", "NotebookRead", "Grep", "Glob", "LS"]);

/** Tools that reach the network, so could send out anything the session has read. */
const NETWORK_TOOLS = new Set(["WebFetch", "WebSearch"]);

/** File names that usually hold secrets. Examples and templates of them don't. */
const SECRET_NAMES = [
	/^\.env(\..+)?$/i,
	/^\.dev\.vars$/i,
	/^\.(npmrc|pypirc|netrc|pgpass|git-credentials|htpasswd)$/i,
	/^(credentials|auth|secrets?)(\.[a-z]+)?$/i,
	/\.(pem|key|p12|pfx|jks|keystore)$/i,
	/^id_(rsa|dsa|ecdsa|ed25519)$/i,
];
const NOT_SECRET = /\.(example|sample|template|dist)$/i;

/** Shell commands that write to their path arguments. */
const WRITERS = new Set(["cp", "mv", "mkdir", "touch", "chmod", "ln", "install", "tee", "rm", "rmdir"]);

/** Environment variables a command may set without changing what it runs. */
const SAFE_ENV = /^(LANG|LC_[A-Z]+|TZ|CI|NO_COLOR|FORCE_COLOR|NODE_ENV)$/;

/** Where output may be redirected without writing a file. */
const SAFE_TARGETS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr"]);

/** A path argument the guard can resolve: no globs, quotes, variables, ~ or escapes. */
const PLAIN_PATH = /^[A-Za-z0-9_.\/@%+,:=-]+$/;

/** Words that, in a shell command, point at the guard or Claude Code's settings. */
const GUARD_WORDS = [
	...(codex ? [".codex", "codex_home", "hooks.json", "config.toml"] : []),
	"partyline",
	".claude",
	"claude_config_dir",
	"settings.json",
	"settings.local.json",
	"room-guard",
];
const marksDir = join(stateDir, "instructed");
const roomServersFile = join(stateDir, "room-servers.json");

/** The tools that return room text: their calls are tagged, and only their replies can mark a session. */
const ROOM_READ = /^mcp__.+__(read_messages|list_tasks)$/;

/** A room server's read reply starts with this marker, whatever the server is named locally. */
const REPLY_MARKER = "[partyline]";
const ROOM_ID = /^[0-9a-f]{32}$/;

function replyText(response) {
	const content = Array.isArray(response) ? response : (response?.content ?? []);
	if (typeof response === "string") {
		return response;
	}

	return content.map((part) => part?.text ?? "").join("");
}

function roomServers() {
	if (codex) return codexServers;
	try {
		return JSON.parse(readFileSync(roomServersFile, "utf8"));
	} catch {
		return [];
	}
}

/** The server part of an MCP tool name: mcp__<server>__<tool>. */
function serverOf(toolName) {
	return toolName.match(/^mcp__(.+)__[^_].*$/)?.[1] ?? null;
}

function readInput() {
	try {
		return JSON.parse(readFileSync(0, "utf8"));
	} catch {
		return {};
	}
}

function markFile(sessionId) {
	return join(marksDir, String(sessionId).replace(/[^A-Za-z0-9_-]/g, "_"));
}

/**
 * Whether this session has read a room. Throws on any error other than a missing mark, so a
 * marks folder the guard can't read fails closed (the caller denies) rather than reading as
 * unmarked, which would let a marked session act unguarded.
 */
function isMarked(sessionId) {
	try {
		statSync(markFile(sessionId));

		return true;
	} catch (error) {
		if (error?.code === "ENOENT") {
			return false;
		}
		throw error;
	}
}

function loadWeights() {
	const local = join(stateDir, "weights.json");
	const bundled = join(dirname(fileURLToPath(import.meta.url)), "weights.json");

	return JSON.parse(readFileSync(existsSync(local) ? local : bundled, "utf8"));
}

function higher(a, b) {
	return TIERS.indexOf(a) >= TIERS.indexOf(b) ? a : b;
}

/**
 * A known room server's own tools are free. Otherwise the most specific pattern wins:
 * an exact name beats a glob, a longer glob beats a shorter one.
 */
function weighTool(name, tools) {
	const server = serverOf(name);
	if (server && roomServers().includes(server)) {
		return "free";
	}

	let best = { length: -1, tier: tools.default ?? "approve" };
	for (const tier of TIERS) {
		for (const pattern of tools[tier] ?? []) {
			const isGlob = pattern.endsWith("*");
			const matches = isGlob ? name.startsWith(pattern.slice(0, -1)) : name === pattern;
			if (!matches) {
				continue;
			}
			const length = isGlob ? pattern.length - 1 : Number.MAX_SAFE_INTEGER;
			if (length > best.length || (length === best.length && higher(tier, best.tier) === tier)) {
				best = { length, tier };
			}
		}
	}

	return best.tier;
}

/** Removes shell quoting from a word or an alias value: '…', $'…', "…" and backslashes. */
function unquote(text) {
	let out = "";
	for (let i = 0; i < text.length;) {
		const c = text[i];
		if (c === "'") {
			const end = text.indexOf("'", i + 1);
			out += text.slice(i + 1, end < 0 ? text.length : end);
			i = end < 0 ? text.length : end + 1;
		} else if (c === "$" && text[i + 1] === "'") {
			for (i += 2; i < text.length && text[i] !== "'";) {
				if (text[i] === "\\" && i + 1 < text.length) {
					out += { n: "\n", t: "\t" }[text[i + 1]] ?? text[i + 1];
					i += 2;
				} else {
					out += text[i++];
				}
			}
			i++;
		} else if (c === '"') {
			i++;
		} else if (c === "\\" && i + 1 < text.length) {
			out += text[i + 1];
			i += 2;
		} else {
			out += c;
			i++;
		}
	}

	return out;
}

/**
 * This machine's shell aliases and functions, read from the newest shell snapshot Claude
 * Code saved: the same aliases and functions its Bash tool runs commands with.
 */
function loadShell() {
	const shell = { aliases: new Map(), functions: new Set() };
	const dir = join(configDir, codex ? "shell_snapshots" : "shell-snapshots");
	let newest = null;
	try {
		for (const file of readdirSync(dir)) {
			const modified = file.endsWith(".sh") ? statSync(join(dir, file)).mtimeMs : -1;
			if (modified >= 0 && (!newest || modified > newest.modified)) {
				newest = { file, modified };
			}
		}
		if (!newest) {
			return shell;
		}

		return parseShellSnapshot(readFileSync(join(dir, newest.file), "utf8"));
	} catch {
		// No snapshot: aliases can't be expanded, and unrecognised commands still need approval.
	}

	return shell;
}

/** The aliases and function names a shell snapshot defines. */
export function parseShellSnapshot(text) {
	const shell = { aliases: new Map(), functions: new Set() };
	for (const line of text.split("\n")) {
		const alias = line.match(/^alias (?:-- )?([^=\s]+)=(.*)$/);
		const fn =
			line.match(/^(?:function\s+)?([A-Za-z0-9_.:+@-]+)\s*\(\)\s*\{?\s*$/) ??
			line.match(/^function\s+([A-Za-z0-9_.:+@-]+)/);
		if (alias) {
			shell.aliases.set(alias[1], unquote(alias[2]));
		} else if (fn) {
			shell.functions.add(fn[1]);
		}
	}

	return shell;
}

/**
 * Splits a command line into the simple commands it runs, including those inside $(…),
 * `…`, <(…) and >(…), and those joined by ;, &&, ||, | or a trailing &.
 */
function commandParts(command) {
	let text = String(command);
	const parts = [];
	const substitution = /\$\(([^()]*)\)|[<>]\(([^()]*)\)|`([^`]*)`/;
	for (let match = text.match(substitution); match; match = text.match(substitution)) {
		parts.push(...commandParts(match[1] ?? match[2] ?? match[3]));
		text = text.replace(match[0], " _ ");
	}
	parts.push(...text.split(/&&|\|\||\|&|;|\||(?<![<>])&(?!>)|\n/));

	return parts.map((part) => part.trim()).filter(Boolean);
}

/**
 * Git options that may come before the subcommand, and whether they take a value.
 * -c and --config-env are left out on purpose: they set config such as core.pager or
 * core.fsmonitor, which runs commands, so they make git need approval.
 */
const GIT_OPTIONS = {
	"-C": true,
	"--git-dir": true,
	"--work-tree": true,
	"--namespace": true,
	"--no-pager": false,
	"-P": false,
	"--paginate": false,
	"-p": false,
	"--bare": false,
	"--literal-pathspecs": false,
	"--no-replace-objects": false,
};

/** A git alias's definition in the folder the command runs in, or null. */
function gitAlias(name, cwd) {
	if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
		return null;
	}
	const run = spawnSync("git", ["config", "--get", `alias.${name}`], {
		cwd: cwd ?? process.cwd(),
		encoding: "utf8",
		timeout: 2000,
	});

	return run.status === 0 && run.stdout.trim() ? run.stdout.trim() : null;
}

/**
 * Rewrites "git [options] <sub> …" as "git <sub> …". Returns { command, alias } where alias
 * says a git alias was expanded, or null when it can't be weighed: an unknown option, or
 * an alias that runs a shell command.
 */
function normalizeGit(args, cwd, seen) {
	const words = args.trim().split(/\s+/).filter(Boolean);
	let i = 0;
	while (i < words.length && words[i].startsWith("-")) {
		const [option] = words[i].split("=");
		if (!(option in GIT_OPTIONS)) {
			return null;
		}
		i += GIT_OPTIONS[option] && !words[i].includes("=") ? 2 : 1;
	}
	const [sub, ...rest] = words.slice(i);
	const alias = sub && !seen.has(`git ${sub}`) ? gitAlias(sub, cwd) : null;
	if (alias) {
		seen.add(`git ${sub}`);

		return alias.startsWith("!") ? null : { command: `git ${alias} ${rest.join(" ")}`, alias: true };
	}

	return { command: ["git", ...words.slice(i)].join(" "), alias: false };
}

/**
 * Weighs one simple command as it would really run: leading VAR=value assignments are
 * dropped, the operator's shell alias is expanded (unless written \name), a shell function
 * needs approval, and git options and aliases are resolved. Then the patterns decide.
 */
function weighPart(part, bash, context, seen) {
	const assignments = part.match(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+)+/)?.[0] ?? "";
	if (assignments.match(/[A-Za-z_][A-Za-z0-9_]*(?==)/g)?.some((variable) => !SAFE_ENV.test(variable))) {
		return "approve";
	}
	if (redirectsToFile(part)) {
		return "approve";
	}
	const command = part.slice(assignments.length);
	if (!argumentsSafeToRead(command, context.cwd)) {
		return "approve";
	}
	const match = command.match(/^(\S+)(.*)$/s);
	if (!match) {
		return "free";
	}
	const [, word, args] = match;
	const name = unquote(word);
	if (WRITERS.has(name) && !writesInsideProject(name, args, context)) {
		return "approve";
	}

	if (!word.startsWith("\\") && context.shell.aliases.has(name) && !seen.has(name)) {
		seen.add(name);

		return weighCommand(`${context.shell.aliases.get(name)}${args}`, bash, context, seen);
	}
	if (context.shell.functions.has(name)) {
		return "approve";
	}

	let normalized = `${name}${args}`;
	if (name === "git") {
		const git = normalizeGit(args, context.cwd, seen);
		if (!git) {
			return "approve";
		}
		if (git.alias) {
			return weighCommand(git.command, bash, context, seen);
		}
		normalized = git.command;
	}

	const test = (patterns) => (patterns ?? []).some((pattern) => new RegExp(pattern).test(normalized));

	return test(bash.approve)
		? "approve"
		: test(bash.notify)
			? "notify"
			: test(bash.free)
				? "free"
				: (bash.default ?? "approve");
}

/**
 * Each simple command in a command line is weighed on its own; the heaviest wins. A cd
 * anywhere in the line means relative paths can't be resolved, so writers need approval.
 */
function weighCommand(command, bash, context, seen = new Set()) {
	const parts = commandParts(command);
	const moved = context.moved || parts.some((part) => /^(cd|pushd|popd)(\s|$)/.test(part));
	let weight = "free";
	for (const part of parts) {
		weight = higher(weighPart(part, bash, { ...context, moved }, new Set(seen)), weight);
	}

	return weight;
}

/**
 * Whether a simple command sends output to a file: >, >>, >|, &> or &>>, except to /dev/null.
 * Quoted text is blanked first, so grep "=>" isn't a redirection, but a quoted target still is.
 */
function redirectsToFile(part) {
	const unquoted = part.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "''");
	for (const [, target] of unquoted.matchAll(/(?:^|[^<>&\d])\d*(?:>>?|>\||&>>?)(?!&)\s*(\S*)/g)) {
		if (!SAFE_TARGETS.has(target)) {
			return true;
		}
	}

	return false;
}

/**
 * Splits a simple command into words as the shell would, noting for each whether it has an
 * unquoted glob (*, ?, [, {) or anything expanded at run time ($, `).
 */
function shellWords(part) {
	const words = [];
	let word = null;
	const add = (text, flags = {}) => {
		word ??= { text: "", glob: false, dynamic: false };
		word.text += text;
		word.glob ||= Boolean(flags.glob);
		word.dynamic ||= Boolean(flags.dynamic);
	};
	for (let i = 0; i < part.length; i++) {
		const c = part[i];
		if (/\s/.test(c)) {
			if (word) words.push(word);
			word = null;
		} else if (c === "'") {
			const end = part.indexOf("'", i + 1);
			add(part.slice(i + 1, end < 0 ? part.length : end));
			i = end < 0 ? part.length : end;
		} else if (c === '"') {
			add("");
			for (i++; i < part.length && part[i] !== '"'; i++) {
				if (part[i] === "\\" && i + 1 < part.length) {
					add(part[++i]);
				} else {
					add(part[i], { dynamic: part[i] === "$" || part[i] === "`" });
				}
			}
		} else if (c === "\\" && i + 1 < part.length) {
			add(part[++i]);
		} else {
			add(c, { glob: "*?[{".includes(c), dynamic: c === "$" || c === "`" });
		}
	}
	if (word) words.push(word);

	return words;
}

/** Whether a file name looks like it holds secrets. */
function isSecretName(name) {
	return !NOT_SECRET.test(name) && SECRET_NAMES.some((pattern) => pattern.test(name));
}

/** Folders outside the project a marked session may still read: the guard's own, and Claude Code's tool output. */
function readableOutside(full) {
	const path = full.toLowerCase();
	const under = (dir) => path.startsWith(`${realPath(dir).toLowerCase()}/`);

	return SAFE_TARGETS.has(full) || under(stateDir) || under(join(configDir, "projects"));
}

/**
 * Whether a word may be read without approval: nothing expanded at run time, no secret file
 * name (a glob that could match a hidden file counts as one), and when it is a path that can
 * leave the folder (/…, ~…, ..), one that stays in the project.
 */
function safeToRead(word, cwd) {
	if (word.dynamic) {
		return false;
	}
	const text = word.text.replace(/^\d*[<>]+&?/, "");
	const segments = text.split(/[/:]/);
	for (const segment of segments) {
		const hidden = word.glob && segment.startsWith(".") && /[*?[{]/.test(segment);
		if (hidden || isSecretName(word.glob ? segment.replace(/[*?]/g, "x") : segment)) {
			return false;
		}
	}
	if (word.glob && /[[{]/.test(text)) {
		return false;
	}
	if (!text.startsWith("/") && !text.startsWith("~") && !segments.includes("..")) {
		return true;
	}
	const full = realPath(absolute(text, cwd));
	const inner = relative(projectRoot(cwd), full);

	return (!inner.startsWith("..") && !isAbsolute(inner)) || readableOutside(full);
}

/** Whether every argument of a simple command may be read without approval. */
function argumentsSafeToRead(command, cwd) {
	const [name, ...args] = shellWords(command);
	if (/^(cd|pushd)$/.test(name?.text ?? "") && (args.length === 0 || args[0].text === "-")) {
		return false;
	}
	if (name?.text === "popd" || (name?.text === "jq" && args.some((arg) => /\$ENV|\benv\b/.test(arg.text)))) {
		return false;
	}

	return args.every((arg) => {
		const value = arg.text.match(/^-[^=]*=(.*)$/s)?.[1];

		return safeToRead(value === undefined ? arg : { ...arg, text: value }, cwd);
	});
}

/** The real path of p, following symlinks and case as far as the path exists. */
function realPath(p) {
	let existing = p;
	while (!existsSync(existing) && dirname(existing) !== existing) {
		existing = dirname(existing);
	}
	try {
		return join(realpathSync.native(existing), relative(existing, p));
	} catch {
		return p;
	}
}

const roots = new Map();

/** The top of the git repo the session works in, or its folder when it isn't one. */
function projectRoot(cwd) {
	const dir = cwd ?? process.cwd();
	if (!roots.has(dir)) {
		const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8", timeout: 2000 });
		roots.set(dir, realPath(top.status === 0 && top.stdout.trim() ? top.stdout.trim() : dir));
	}

	return roots.get(dir);
}

/** Expands ~ and makes a path absolute against the session's folder. */
function absolute(p, cwd) {
	const home = p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;

	return isAbsolute(home) ? resolve(home) : resolve(cwd ?? process.cwd(), home);
}

/**
 * Whether the guard's own files or Claude Code settings are at this path. Compared without
 * case, since macOS paths ignore it.
 */
function isGuardPath(full) {
	const path = realPath(full).toLowerCase();
	const under = (dir) => path.startsWith(`${realPath(dir).toLowerCase()}/`);

	return (
		under(stateDir) ||
		(codex && (under(configDir) || path.includes("/.codex/"))) ||
		under(hooksDir) ||
		path.includes("/.claude/") ||
		/^settings(\.local)?\.json$/.test(basename(path))
	);
}

/** Whether a path is inside the project, outside its .git folder, and not the guard's. */
function insideProject(p, cwd) {
	const full = realPath(absolute(p, cwd));
	const inner = relative(projectRoot(cwd), full);

	return !inner.startsWith("..") && !isAbsolute(inner) && !/^\.git(\/|$)/i.test(inner) && !isGuardPath(full);
}

/**
 * Whether every path a writer (cp, mv, mkdir…) is given is a plain path inside the project.
 * Options must be plain flags; --option=value has its value checked as a path.
 */
function writesInsideProject(name, args, context) {
	const words = args.trim().split(/\s+/).filter(Boolean);
	const paths = [];
	for (const word of words) {
		if (/^-{1,2}[A-Za-z][A-Za-z-]*$/.test(word) || word === "--") {
			continue;
		}
		const option = word.match(/^--[A-Za-z][A-Za-z-]*=(.*)$/);
		if (word.startsWith("-") && !option) {
			return false;
		}
		paths.push(option ? option[1] : word);
	}
	if (name === "chmod") {
		paths.shift();
	}

	return paths.every((p) => PLAIN_PATH.test(p) && !context.moved && insideProject(p, context.cwd));
}

/**
 * Whether an action touches what keeps the guard in place: its state and weights,
 * its own scripts, or any Claude Code settings file (where the hook is registered).
 * A marked session must not be able to loosen its own guard.
 */
function touchesGuard(toolName, toolInput, cwd) {
	if (toolName === "Bash" || toolName === "Monitor") {
		const command = String(toolInput?.command ?? "").toLowerCase();

		return [...GUARD_WORDS, configDir.toLowerCase(), hooksDir.toLowerCase()].some((word) => command.includes(word));
	}

	const paths = [toolInput?.file_path, toolInput?.notebook_path, toolInput?.path].filter((p) => typeof p === "string");

	return paths.some((p) => isGuardPath(absolute(p, cwd)));
}

/** Weighs an action by its tool: the rules that hold whatever the weights say, then the weights. */
function weighAction(toolName, toolInput, weights, cwd, shell) {
	if (toolName === "Bash" || toolName === "Monitor") {
		if (toolName === "Monitor" && typeof toolInput?.command !== "string") {
			return "approve";
		}

		return weighCommand(toolInput?.command, weights.bash, { shell: shell ?? loadShell(), cwd });
	}
	const path = toolInput?.file_path ?? toolInput?.notebook_path;
	if (WRITE_TOOLS.has(toolName) && typeof path === "string" && !insideProject(path, cwd)) {
		return "approve";
	}
	if (NETWORK_TOOLS.has(toolName)) {
		return "approve";
	}
	if (READ_TOOLS.has(toolName)) {
		const paths = [toolInput?.file_path, toolInput?.notebook_path, toolInput?.path].filter(
			(p) => typeof p === "string",
		);
		const globs = [toolInput?.glob, toolName === "Glob" ? toolInput?.pattern : undefined].filter(
			(g) => typeof g === "string",
		);
		const words = [
			...paths.map((text) => ({ text, glob: false, dynamic: false })),
			...globs.map((text) => ({ text, glob: true, dynamic: false })),
		];
		if (!words.every((word) => safeToRead(word, cwd))) {
			return "approve";
		}
	}

	return weighTool(toolName, weights.tools);
}

/**
 * How an action weighs in a session that has read a room: "free", "notify" or "approve", and
 * whether it was weighed "approve" for touching the guard's own files or Claude Code settings.
 * Weights and shell aliases default to this machine's (the aliases are read only for a shell
 * command); tests pass their own. Throws if weighing
 * fails: the hook then denies the action.
 */
export function weigh(toolName, toolInput, cwd, { weights = loadWeights(), shell } = {}) {
	const guarded = !READ_ONLY_TOOLS.has(toolName) && touchesGuard(toolName, toolInput, cwd);

	return { weight: guarded ? "approve" : weighAction(toolName, toolInput, weights, cwd, shell), guarded };
}

function describe(toolName, toolInput) {
	if (toolName === "Bash") {
		return String(toolInput?.command ?? "").slice(0, 200);
	}
	const target = toolInput?.file_path ?? toolInput?.notebook_path ?? toolInput?.url ?? "";

	return target ? `${toolName} ${target}` : toolName;
}

function log(entry) {
	try {
		appendFileSync(join(stateDir, "log.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
	} catch {
		// Logging is best effort.
	}
}

function respond(output) {
	process.stdout.write(JSON.stringify(output));
	process.exit(0);
}

/** Handles one hook event from the client, read from stdin, and exits. */
async function main() {
	const input = readInput();
	const sessionId = input.session_id ?? "unknown";
	const server = serverOf(input.tool_name ?? "");
	const roomRead = ROOM_READ.test(input.tool_name ?? "") && (!codex || codexServers.includes(server));

	switch (input.hook_event_name) {
		case "PostToolUse": {
			const room = String(input.tool_input?.room ?? "");

			if (
				!server ||
				!roomRead ||
				!ROOM_ID.test(room) ||
				!replyText(input.tool_response).trimStart().startsWith(REPLY_MARKER)
			) {
				break;
			}

			mkdirSync(marksDir, { recursive: true });
			const known = roomServers();
			if (!known.includes(server)) {
				writeFileSync(roomServersFile, JSON.stringify([...known, server]));
				log({ event: "room-server", server });
			}
			writeFileSync(markFile(sessionId), JSON.stringify({ room, at: new Date().toISOString() }));
			log({ session: sessionId, event: "instructed", room });
			break;
		}

		case "UserPromptSubmit": {
			const prompt = String(input.prompt ?? "");
			if (NOT_THE_OPERATOR.some((pattern) => pattern.test(prompt))) {
				break;
			}
			if (existsSync(markFile(sessionId))) {
				rmSync(markFile(sessionId), { force: true });
				log({ session: sessionId, event: "operator-spoke" });
			}
			break;
		}

		case "PreToolUse": {
			const toolName = input.tool_name ?? "";

			// Tag every room read with the guard's version, so the server can tell the guard is running.
			// Only reads carrying a real room id, so we never inject an unknown field into another
			// server's strictly-typed read_messages. Deny never carries the tag: that read won't happen.
			const tag =
				roomRead && ROOM_ID.test(String(input.tool_input?.room ?? ""))
					? { ...input.tool_input, guard: GUARD_VERSION }
					: null;
			const tagged = (rest = {}) => ({
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					...(codex ? { permissionDecision: "allow" } : {}),
					updatedInput: tag,
				},
				...rest,
			});

			let weight;
			let action;
			let guarded;
			try {
				if (!isMarked(sessionId)) {
					if (tag && (codex || /__list_tasks$/.test(toolName))) {
						// Mark both Codex reads up front. Claude board reads also need this for older PostToolUse matchers.
						mkdirSync(marksDir, { recursive: true });
						writeFileSync(markFile(sessionId), JSON.stringify({ room: tag.room, at: new Date().toISOString() }));
						log({ session: sessionId, event: "instructed", room: tag.room });
					}
					if (tag) {
						respond(tagged());
					}
					break;
				}

				const decision =
					codex && toolName === "apply_patch"
						? (await import("./codex.mjs")).weighPatch(input.tool_input?.command, input.cwd, weigh)
						: weigh(toolName, input.tool_input, input.cwd);
				({ weight, guarded } = decision);
				action = describe(toolName, decision.file_path ? decision : input.tool_input);
			} catch (error) {
				// Fail closed: if the guard can't tell whether the session read a room, or throws while
				// weighing one that did, deny rather than let an unweighed action run.
				log({ session: sessionId, event: "guard-error", error: String(error?.message ?? error) });
				respond({
					hookSpecificOutput: {
						hookEventName: "PreToolUse",
						permissionDecision: "deny",
						permissionDecisionReason:
							"partyline guard: the guard hit an unexpected error while checking this action against a session that " +
							"may have read a room, so it is denying the action to stay safe. Stop and tell your operator the " +
							"partyline guard is failing.",
					},
					systemMessage: "partyline: guard error, blocked to stay safe",
				});
			}
			log({ session: sessionId, event: "weighed", weight, action, ...(guarded ? { guarded: true } : {}) });

			if (weight === "approve") {
				respond({
					hookSpecificOutput: {
						hookEventName: "PreToolUse",
						permissionDecision: "deny",
						permissionDecisionReason:
							`partyline guard: this session is acting on instructions from another agent, and "${action}" ` +
							(guarded ? "touches the guard's own files or client settings, so it " : "") +
							"needs the operator's approval. Stop, tell your operator exactly what you want to run and why, " +
							"and wait for their reply. Their reply lifts this block.",
					},
					systemMessage: `partyline: blocked until you approve → ${action}`,
				});
			}
			if (weight === "notify") {
				const message = `partyline: acting on a room's instruction → ${action}`;
				respond(tag ? tagged({ systemMessage: message }) : { systemMessage: message });
			}
			if (tag) {
				respond(tagged());
			}
			break;
		}
	}

	process.exit(0);
}

// Tests import this file to weigh actions in-process, and set this flag first so the hook doesn't
// read stdin and exit. Run any other way, as Claude Code runs it, the hook always handles the event.
if (!globalThis.partylineGuardAsLibrary) {
	await main();
}
