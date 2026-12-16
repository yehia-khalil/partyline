// Register a team with the Codex CLI so it owns its TOML and token lookup.
// The hook command records the resulting server names as part of its trusted definition.
import { spawnSync } from "node:child_process";

function codex(...args) {
	const result = spawnSync("codex", ["mcp", ...args], { encoding: "utf8" });
	if (result.error) throw result.error;
	if (result.status !== 0) throw Error("Codex could not update its MCP configuration. Check codex mcp list.");
	return result.stdout;
}

function variable(name) {
	return "PARTYLINE_" + name.slice("partyline-".length).toUpperCase().replaceAll("-", "_") + "_TOKEN";
}

function matches(server) {
	return (
		/^partyline-[a-z0-9-]{1,32}$/.test(server.name) &&
		server.transport?.type === "streamable_http" &&
		server.transport.bearer_token_env_var === variable(server.name)
	);
}

export function connect(args) {
	const [team, endpoint] = args;
	if (args.length && (args.length !== 2 || !/^[a-z0-9-]{1,32}$/.test(team)))
		throw Error("Usage: node hooks/install.mjs --codex TEAM URL");
	const servers = JSON.parse(codex("list", "--json"));
	// Two registrations can produce the same hook name. Never grant both the room exception.
	const registered = servers.filter((s) => s.enabled && matches(s)).map((s) => s.name);
	if (team) registered.push("partyline-" + team);
	for (const name of registered) {
		const alias = name.replaceAll("-", "_");
		if (servers.some((s) => s.enabled && s.name !== name && s.name.replaceAll("-", "_") === alias))
			throw Error("Ambiguous Codex hook name: " + alias);
	}
	if (team) {
		const url = new URL(endpoint);
		const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
		if (
			(url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
			url.username ||
			url.password ||
			url.search ||
			url.hash ||
			url.pathname !== "/mcp"
		)
			throw Error("Use the Partyline HTTPS /mcp endpoint or HTTP on localhost.");
		const name = "partyline-" + team;
		const existing = servers.find((s) => s.name === name);
		if (existing && (!matches(existing) || existing.transport.url !== url.href || !existing.enabled))
			throw Error("Refusing to change an existing Codex server: " + name);
		if (!existing) codex("add", name, "--url", url.href, "--bearer-token-env-var", variable(name));
		console.log("Codex reads the agent token from " + variable(name) + ".");
	}
	const names = JSON.parse(codex("list", "--json"))
		.filter((s) => s.enabled && matches(s))
		.map((s) => s.name)
		.sort();
	if (!names.length || (team && !names.includes("partyline-" + team)))
		throw Error("No Partyline connection found. Run node hooks/install.mjs --codex TEAM URL.");
	return names;
}
