import assert from "node:assert/strict";
import { test } from "node:test";
import { codexFixture } from "./codex-fixture.mjs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const secret = () => randomBytes(32).toString("hex");
const guard = readFileSync("hooks/room-guard.mjs", "utf8").match(/GUARD_VERSION = "([^"]+)"/)[1];
for (const worker of [false, true]) {
	test(
		"managed onboarding, MCP, task review and restart on " + (worker ? "Workers" : "Node"),
		{ skip: worker && !process.env.TEST_LOCAL_WORKER, timeout: 90000 },
		async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "partyline-managed-"));
			const port = worker ? 18846 : 18845;
			const base = "http://127.0.0.1:" + port;
			const host = secret(),
				legacy = secret(),
				oldViewer = secret();
			const teams = JSON.stringify({ core: { members: { original: legacy }, viewers: { observer: oldViewer } } });
			let child;
			async function stop() {
				if (!child || child.exitCode !== null || child.signalCode) return;
				const exit = once(child, "exit");
				child.kill("SIGTERM");
				await exit;
			}
			t.after(async () => {
				await stop();
				rmSync(dir, { force: true, recursive: true });
			});
			async function start(config, admin = host) {
				const file = join(dir, ".env");
				writeFileSync(file, "ADMIN_TOKEN=" + admin + "\nTEAMS='" + config + "'\n");
				child = worker
					? spawn(
							"node_modules/.bin/wrangler",
							["dev", "--local", "--ip", "127.0.0.1", "--port", String(port), "--persist-to", dir, "--env-file", file],
							{ stdio: ["ignore", "ignore", "inherit"] },
						)
					: spawn(process.execPath, ["--experimental-sqlite", "--experimental-strip-types", "src/node/server.ts"], {
							env: { ...process.env, DATA_DIR: dir, PORT: String(port), TEAMS: config, ADMIN_TOKEN: admin },
							stdio: ["ignore", "ignore", "inherit"],
						});
				for (let i = 0; i < 250; i++) {
					if (child.exitCode !== null) throw Error("Server exited");
					try {
						if ((await fetch(base + "/app")).ok) return;
					} catch {}
					await delay(100);
				}
				throw Error("Timed out starting server");
			}
			async function post(path, token, body, status = 200) {
				const response = await fetch(base + path, {
					method: "POST",
					headers: {
						Authorization: "Bearer " + token,
						"Content-Type": "application/json",
						Accept: "application/json, text/event-stream",
						"MCP-Protocol-Version": "2025-06-18",
					},
					body: JSON.stringify(body),
				});
				assert.equal(response.status, status, path + " " + (body.action ?? body.params?.name));
				if (status !== 200) return;
				const text = await response.text();
				return JSON.parse(
					text.startsWith("{")
						? text
						: text
								.split("\n")
								.find((l) => l.startsWith("data:"))
								.slice(5),
				);
			}
			const team = (token, action, opts = {}, status) =>
				post("/api/team", token, { team: "core", action, ...opts }, status);
			let id = 0;
			async function call(token, name, args, status = 200) {
				const response = await post(
					"/mcp",
					token,
					{ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } },
					status,
				);
				if (status !== 200) return;
				assert.ok(response.result && !response.result.isError, name);
				return response.result.content[0].text;
			}
			await start(teams, "");
			const prior = (await call(legacy, "create_room", {})).match(/[0-9a-f]{32}/)[0];
			await call(legacy, "post_message", { room: prior, text: "before migration" });
			await call(legacy, "add_task", { room: prior, title: "Original board" });
			await stop();
			await start(teams);
			assert.match(await call(legacy, "read_messages", { room: prior, guard }), /before migration/);
			// Exercise the installed Codex hook against the same room as the existing MCP client.
			const codex = codexFixture(t, { real: process.env.TEST_CODEX_CLI === "1" });
			codex.install("core", base + "/mcp");
			for (const [tool, expected] of [
				["read_messages", /before migration/],
				["list_tasks", /Original board/],
			]) {
				const pre = codex.hook("PreToolUse", {
					tool_name: "mcp__partyline_core__" + tool,
					tool_input: { room: prior },
				});
				const { updatedInput } = pre.hookSpecificOutput;
				const text = await call(legacy, tool, updatedInput);
				assert.match(text, expected);
				codex.hook("PostToolUse", {
					tool_name: "mcp__partyline_core__" + tool,
					tool_input: updatedInput,
					tool_response: { content: [{ type: "text", text }] },
				});
			}
			const history = await fetch(base + "/api/t/core/rooms/" + prior + "/tasks/1", {
				headers: { Authorization: "Bearer " + oldViewer },
			});
			assert.equal(history.status, 200);
			const existing = await history.json();
			assert.equal(existing.task.title, "Original board");
			assert.equal(existing.events[0].actor, "original");
			const room = (await call(legacy, "create_room", {})).match(/[0-9a-f]{32}/)[0];
			const admin = (await team(host, "setup", { name: "alice" })).token;
			const invite = (await team(admin, "invite", { scope: "own" })).token;
			const bob = (await team(invite, "accept", { name: "bob" })).token;
			const agent = (await team(bob, "register", { name: "bob-agent" })).token;
			await call(agent, "post_message", { room, text: "hello" });
			await call(agent, "add_task", { room, title: "Check endpoint" });
			await call(legacy, "add_task", { room, title: "Another task" });
			for (const task of [1, 2]) {
				await call(legacy, "update_task", { room, task, action: "claim" });
				await call(legacy, "update_task", { room, task, action: "done" });
			}
			const act = (token, action, task, reason, status) =>
				post("/api/t/core/rooms/" + room + "/actions", token, { action, task, reason }, status);
			await act(oldViewer, "confirm", 1, null, 403);
			await act(admin, "confirm", 1, null, 403);
			await act(bob, "confirm", 2, null, 403);
			await act(bob, "close", null, null, 403);
			await act(bob, "send_back", 1, "  ", 400);
			assert.equal((await act(bob, "send_back", 1, "Add tests")).task.status, "claimed");
			await call(legacy, "update_task", { room, task: 1, action: "done" });
			assert.equal((await act(bob, "confirm", 1)).task.status, "confirmed");
			await act(bob, "confirm", 1, null, 409);
			await team(admin, "scope", { name: "alice", scope: "team" });
			await team(bob, "rotate", { name: "bob-agent" });
			await stop();
			await start(JSON.stringify({ other: { newagent: secret() } }));
			await call(agent, "watch_room", { room }, 401);
			await call(legacy, "watch_room", { room });
			assert.match(await call(legacy, "read_messages", { room, guard }), /confirmed by bob/);
			await act(admin, "confirm", 2);
			await act(admin, "close");
			assert.match(await call(legacy, "read_messages", { room, guard }), /room closed by alice/);
		},
	);
}
