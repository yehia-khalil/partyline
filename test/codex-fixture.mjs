import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
export function codexFixture(t, { real = false } = {}) {
	const home = mkdtempSync(join(tmpdir(), "codex-home-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const repo = mkdtempSync(join(tmpdir(), "work-"));
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	const file = join(home, "hooks.json");
	const read = () => JSON.parse(readFileSync(file, "utf8"));
	// CI does not need an installed or signed-in Codex CLI.
	if (!real)
		writeFileSync(
			join(home, "codex"),
			`#!/usr/bin/env node
 const fs=require("node:fs");
 const path=process.env.CODEX_HOME+"/servers.json";
 const servers=fs.existsSync(path)?JSON.parse(fs.readFileSync(path,"utf8")):[];
 const [mcp,action,name,urlFlag,url,envFlag,variable]=process.argv.slice(2);
 if(mcp!=="mcp")process.exit(1);
 if(action==="list")console.log(JSON.stringify(servers));
 else if(action==="add"&&urlFlag==="--url"&&envFlag==="--bearer-token-env-var"){
 servers.push({name,enabled:true,transport:{type:"streamable_http",url,bearer_token_env_var:variable}});
 fs.writeFileSync(path,JSON.stringify(servers));
 }else process.exit(1);
 `,
			{ mode: 0o755 },
		);
	const env = {
		...process.env,
		CODEX_HOME: home,
		CLAUDE_CONFIG_DIR: join(home, "claude"),
		PATH: home + ":" + process.env.PATH,
	};
	function install(...args) {
		const p = spawnSync(process.execPath, ["hooks/install.mjs", "--codex", ...args], { env, encoding: "utf8" });
		assert.equal(p.status, 0, p.stderr);
	}
	function hook(event, fields) {
		const command = read().hooks[event].at(-1).hooks[0].command;
		const p = spawnSync("sh", ["-c", command], {
			env,
			encoding: "utf8",
			input: JSON.stringify({ hook_event_name: event, session_id: "sample", cwd: repo, ...fields }),
		});
		assert.equal(p.status, 0, p.stderr);
		return p.stdout ? JSON.parse(p.stdout) : null;
	}
	return { file, home, read, install, hook, repo };
}
