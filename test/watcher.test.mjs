import assert from "node:assert/strict";
import { test } from "node:test";
import { once, EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import WebSocket from "ws";
import { openGateway } from "../src/watcher/gateway.mjs";
import { AppServer, connectCodex, makeReader, readCursor } from "../src/watcher/app-server.mjs";
import { RoomQueue, RoomTickets, notice } from "../src/watcher/rooms.mjs";
import { watch } from "../src/watcher/watch.mjs";

const A = "a".repeat(32);
const B = "b".repeat(32);
const alias = "partyline-core";
const tick = async (predicate, limit = 4000) => {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > limit) throw new Error("Timed out waiting for test condition");
		await delay(10);
	}
};

test("notices yield only their configured room's numeric high-water mark", () => {
	assert.deepEqual(notice(`[partyline ${A}] new message #7 from bob. Other text is ignored.`, A), { seq: 7 });
	assert.deepEqual(notice(`[partyline ${A}] 4 new messages since #7, latest #11. Call read_messages.`, A), { seq: 11 });
	assert.equal(notice(`[partyline ${B}] new message #7 from somebody.`, A), null);
	assert.equal(notice(`[partyline ${A}] new message #9007199254740999 from bob.`, A), null);
	assert.deepEqual(notice(`[partyline ${A}] room closed, no new messages will arrive. Stop watching this room.`, A), {
		closed: true,
	});
});

test("queue debounces, deduplicates, preserves later notices, and separates rooms", async () => {
	const calls = [],
		summaries = [];
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const queue = new RoomQueue(
		async (input) => {
			calls.push(input);
			if (calls.length === 1) await gate;
			return { cursor: input.through, summary: "done" };
		},
		{ debounce: 15, onSummary: (room) => summaries.push(room) },
	);
	queue.add(A, 0);
	queue.add(B, 10);
	queue.push(A, 1);
	queue.push(A, 2);
	queue.push(A, 1);
	await tick(() => calls.length === 1);
	queue.push(B, 11);
	queue.push(A, 3);
	queue.push(A, 3);
	await delay(25);
	assert.equal(calls.length, 1);
	release();
	await tick(() => summaries.length === 3);
	assert.deepEqual(calls, [
		{ room: A, since: 0, through: 2 },
		{ room: B, since: 10, through: 11 },
		{ room: A, since: 2, through: 3 },
	]);
});

test("a failed or unverified read pauses without advancing or spinning", async () => {
	let attempts = 0,
		errors = 0;
	const queue = new RoomQueue(
		async ({ since }) => {
			attempts++;
			return { cursor: since };
		},
		{
			debounce: 1,
			onError: () => errors++,
		},
	);
	queue.add(A, 2);
	queue.push(A, 3);
	await tick(() => errors === 1);
	queue.push(A, 4);
	await delay(30);
	assert.equal(attempts, 1);
	assert.equal(queue.cursor(A), 2);
});

function item(room, since, last) {
	return {
		type: "mcpToolCall",
		server: alias,
		tool: "read_messages",
		status: "completed",
		arguments: { room, since },
		result: { content: [{ type: "text", text: `[Partyline]\n\ntext\n\nLast seq: ${last}` }] },
	};
}

test("app-server routing starts one thread per room and ignores prose as read evidence", async () => {
	const calls = [];
	let thread = 0,
		turn = 0;
	const server = new EventEmitter();
	server.call = async (method, params) => {
		calls.push({ method, params });
		if (method === "thread/start") return { thread: { id: `thread-${++thread}` } };
		if (method === "mcpServerStatus/list") return inventory("local");
		const id = `turn-${++turn}`;
		const room = turn === 2 ? B : A;
		const since = turn === 3 ? 1 : 0;
		// The notification intentionally arrives before the turn/start reply.
		server.emit("notice", {
			method: "item/completed",
			params: { threadId: "unrelated", turnId: id, item: item(room, since, 99) },
		});
		server.emit("notice", {
			method: "item/completed",
			params: { threadId: params.threadId, turnId: id, item: item(room, since, since + 1) },
		});
		server.emit("notice", {
			method: "item/completed",
			params: { threadId: params.threadId, turnId: id, item: { type: "agentMessage", text: "Last seq: 99" } },
		});
		server.emit("notice", {
			method: "turn/completed",
			params: { threadId: params.threadId, turn: { id, status: "completed" } },
		});
		return { turn: { id } };
	};
	const run = makeReader(server, alias, "/tmp", { bind: () => "local" });
	assert.equal((await run({ room: A, since: 0 })).cursor, 1);
	assert.equal((await run({ room: B, since: 0 })).cursor, 1);
	assert.equal((await run({ room: A, since: 1 })).cursor, 2);
	assert.deepEqual(
		calls.filter((call) => call.method === "turn/start").map((call) => call.params.threadId),
		["thread-1", "thread-2", "thread-1"],
	);
	assert.equal(readCursor(item(B, 0, 10), alias, A, 0), null);
	const refused = item(A, 0, 10);
	refused.result.isError = true;
	assert.equal(readCursor(refused, alias, A, 0), null);
});

test("ticket URL must match the configured origin, team, room and reconnect cursor", async () => {
	const candidate = (host, n) =>
		new Response(
			JSON.stringify({
				result: {
					content: [
						{
							type: "text",
							text: `Use wss://${host}/t/core/rooms/${A}/ws?since=${n}&ticket=${"d".repeat(64)} for Monitor`,
						},
					],
				},
			}),
		);
	for (const [host, seq] of [
		["other.example", 2],
		["party.example", 9],
	]) {
		const tickets = new RoomTickets("https://party.example", "core", "test", async () => candidate(host, seq));
		await assert.rejects(tickets.open(A, 2), /unexpected/);
	}
});

test(
	"real local Partyline server: distinct member creates/posts, watcher joins two streams and reconnects",
	{ timeout: 20000 },
	async (t) => {
		const data = await mkdtemp(join(tmpdir(), "partyline-watch-fixture-"));
		const listener = createServer().listen(0, "127.0.0.1");
		await once(listener, "listening");
		const port = listener.address().port;
		await new Promise((resolve) => listener.close(resolve));
		const base = `http://localhost:${port}`;
		const author = "a".repeat(64),
			watcher = "b".repeat(64);
		const guard = (await readFile("hooks/room-guard.mjs", "utf8")).match(/GUARD_VERSION = "([^"]+)"/)[1];
		const proc = spawn(process.execPath, ["--experimental-sqlite", "src/node/server.ts"], {
			env: {
				...process.env,
				PORT: String(port),
				DATA_DIR: data,
				TEAMS: JSON.stringify({ core: { "alice-claude": author, "bob-codex": watcher } }),
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		const stop = new AbortController();
		t.after(async () => {
			stop.abort();
			if (proc.exitCode === null) {
				proc.kill();
				await once(proc, "exit");
			}
			await rm(data, { recursive: true, force: true });
		});
		let running = false;
		proc.stdout.on("data", (chunk) => {
			if (String(chunk).includes("listening")) running = true;
		});
		await tick(() => running);
		async function mcp(token, name, args) {
			const r = await fetch(base + "/mcp", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
					"MCP-Protocol-Version": "2025-06-18",
					Authorization: `Bearer ${token}`,
				},
				body: JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id: 1, params: { name, arguments: args } }),
			});
			assert.equal(r.status, 200);
			const body = await r.text();
			const response = JSON.parse(
				body.trimStart().startsWith("{")
					? body
					: body
							.split(/\r?\n/)
							.find((s) => s.startsWith("data: "))
							.slice(6),
			);
			assert.equal(response.result.isError, undefined);
			return response.result.content[0].text;
		}
		const [roomA, roomB] = await Promise.all([mcp(author, "create_room", {}), mcp(author, "create_room", {})]).then(
			(rows) => rows.map((row) => /\b[a-f0-9]{32}\b/.exec(row)[0]),
		);
		const records = [],
			errs = [],
			logs = [],
			sockets = [];
		const runner = new RoomQueue(
			async ({ room, since }) => {
				// A deterministic test peer reads through the real server; this is not a live model.
				const content = await mcp(watcher, "read_messages", { room, since, guard });
				return { cursor: Number(/Last seq: (\d+)/.exec(content)[1]), summary: content };
			},
			{
				debounce: 40,
				onSummary: (room, summary) => records.push({ room, summary }),
				onError: (_room, e) => errs.push(e.message),
			},
		);
		const tickets = new RoomTickets(base, "core", watcher);
		const launch = (room) =>
			watch({
				room,
				tickets,
				queue: runner,
				signal: stop.signal,
				log: (event, id) => logs.push({ event, id }),
				openSocket: (url) => {
					const socket = new WebSocket(url);
					sockets.push({ room, socket });
					return socket;
				},
			});
		const runs = [launch(roomA), launch(roomB)];
		await tick(() => logs.filter((x) => x.event === "watching").length === 2);
		await mcp(author, "post_message", { room: roomA, text: "Room A only" });
		await mcp(author, "post_message", { room: roomB, text: "Room B only" });
		await tick(() => records.length === 2 || errs.length);
		assert.deepEqual(errs, []);
		assert.match(records.find((x) => x.room === roomA).summary, /Room A only/);
		assert.doesNotMatch(records.find((x) => x.room === roomB).summary, /Room A only/);
		sockets.find((x) => x.room === roomA).socket.terminate();
		await tick(() => logs.some((x) => x.event === "reconnecting" && x.id === roomA));
		await mcp(author, "post_message", { room: roomA, text: "Missed while offline" });
		await tick(() => records.length === 3 || errs.length);
		assert.deepEqual(errs, []);
		assert.match(records.at(-1).summary, /Missed while offline/);
		assert.doesNotMatch(records.at(-1).summary, /Room A only/);
		await mcp(author, "post_message", { room: roomA, text: "Final before closure" });
		await mcp(author, "close_room", { room: roomA });
		await tick(() => logs.some((x) => x.event === "closed" && x.id === roomA));
		await runs[0];
		assert.equal(records.length, 4);
		assert.match(records.at(-1).summary, /Final before closure/);
		assert.deepEqual(errs, []);
		stop.abort();
		await Promise.all(runs);
	},
);

function inventory(httpUrl) {
	return { data: [{ name: alias, httpUrl, tools: { read_messages: {} } }] };
}

test("a room endpoint blocks foreign reads and other tools before forwarding", async (t) => {
	const forwarded = [];
	const gateway = await openGateway("https://party.example", "test", async (url, opts) => {
		forwarded.push(JSON.parse(opts.body).params);
		return new Response("ok");
	});
	t.after(() => gateway.close());
	const a = gateway.bind(A),
		b = gateway.bind(B);
	const call = async (url, room, name = "read_messages", auth = gateway.secret) =>
		(
			await fetch(url, {
				method: "POST",
				headers: { Authorization: "Bearer " + auth },
				body: JSON.stringify({ method: "tools/call", params: { name, arguments: { room } } }),
			})
		).status;
	assert.equal(await call(gateway.bind(null), A), 403);
	assert.equal(await call(a, B), 403);
	assert.equal(await call(b, A), 403);
	assert.equal(await call(a, A, "post_message"), 403);
	assert.equal(await call(a, A, "read_messages", "wrong"), 403);
	assert.equal(await call(a, A), 200);
	assert.equal(await call(b, B), 200);
	assert.deepEqual(
		forwarded.map((p) => p.arguments.room),
		[A, B],
	);
});

test("no turn starts when Codex ignores the scoped endpoint", async () => {
	const server = {
		call: async (method) => {
			if (method === "thread/start") return { thread: { id: "t" } };
			assert.equal(method, "mcpServerStatus/list");
			return inventory("unscoped");
		},
	};
	await assert.rejects(makeReader(server, alias, "/tmp", { bind: () => "local" })({ room: A, since: 0 }), /dedicated/);
});

test("late turn start response cannot leave the app-server available for another turn", async () => {
	const { PassThrough } = await import("node:stream");
	const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
	let killed = false,
		late;
	child.kill = () => {
		killed = true;
	};
	const server = new AppServer(child, 20);
	child.stdin.on("data", (line) => {
		const { method, id } = JSON.parse(line);
		const reply = (result) => child.stdout.write(JSON.stringify({ id, result }) + "\n");
		if (method === "thread/start") reply({ thread: { id: "t" } });
		else if (method === "mcpServerStatus/list") reply(inventory("local"));
		else late = () => reply({ turn: { id: "late" } });
	});
	const run = makeReader(server, alias, "/tmp", { bind: () => "local" });
	await assert.rejects(run({ room: A, since: 0 }), /turn\/start timed out/);
	late();
	assert.ok(killed);
	await assert.rejects(run({ room: B, since: 0 }), /closed/);
	assert.equal(server.listenerCount("notice"), 0);
});

test("closure waits for an in-flight read and all remaining pages, ignoring later notices", async () => {
	const gate = Promise.withResolvers(),
		started = Promise.withResolvers();
	const summaries = [];
	const queue = new RoomQueue(
		async ({ since }) => {
			started.resolve();
			await gate.promise;
			return { cursor: since + 1, summary: since + 1 };
		},
		{ debounce: 1, onSummary: (_, summary) => summaries.push(summary) },
	);
	queue.add(A, 0);
	queue.push(A, 1);
	await started.promise;
	queue.push(A, 3);
	const done = queue.finish(A, new AbortController().signal);
	queue.push(A, 4);
	gate.resolve();
	await done;
	queue.remove(A);
	assert.deepEqual(summaries, [1, 2, 3]);
});

test("interrupt acknowledgement without turn completion shuts down the server", async () => {
	const server = new EventEmitter();
	const calls = [];
	server.close = () => {
		server.closed = true;
	};
	server.call = async (method) => {
		calls.push(method);
		if (method === "thread/start") return { thread: { id: "t" } };
		if (method === "mcpServerStatus/list") return inventory("local");
		if (method === "turn/start") return { turn: { id: "active" } };
		return {};
	};
	await assert.rejects(
		makeReader(server, alias, "/tmp", { bind: () => "local" }, 10)({ room: A, since: 0 }),
		/timed out/,
	);
	assert.equal(calls.at(-1), "turn/interrupt");
	assert.ok(server.closed);
});

test("abort releases a closing room even if its read has stalled", async () => {
	const gate = Promise.withResolvers();
	const started = Promise.withResolvers();
	const controller = new AbortController();
	const summaries = [];
	const queue = new RoomQueue(
		async () => {
			started.resolve();
			return gate.promise;
		},
		{ debounce: 1, onSummary: (room) => summaries.push(room) },
	);
	queue.add(A, 0);
	queue.push(A, 1);
	await started.promise;
	const done = queue.finish(A, controller.signal);
	controller.abort();
	await done;
	queue.remove(A);
	gate.resolve({ cursor: 1 });
	await delay(0);
	assert.deepEqual(summaries, []);
});

test("only the scoped read tool is preapproved in the watcher process", async () => {
	const { PassThrough } = await import("node:stream");
	const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} });
	child.stdin.on("data", (line) => {
		const { id, method } = JSON.parse(line);
		if (id)
			child.stdout.write(JSON.stringify({ id, result: method === "initialize" ? {} : inventory("local") }) + "\n");
	});
	const server = await connectCodex(alias, { bind: () => "local", secret: "temporary" }, (_, args, options) => {
		assert.deepEqual(
			args.filter((arg) => arg.includes("approval")),
			['mcp_servers.partyline-core.tools.read_messages.approval_mode="approve"'],
		);
		assert.ok(args.includes('mcp_servers.partyline-core.enabled_tools=["read_messages"]'));
		assert.equal(options.env.PARTYLINE_CORE_TOKEN, "temporary");
		return child;
	});
	server.close();
});

test("missing, blank, partial and stale summaries pause the room without advancing", async () => {
	const read = item(A, 0, 1);
	const answer = { type: "agentMessage", phase: "final_answer", text: "First page" };
	for (const items of [
		[read],
		[read, { ...answer, text: " \n " }],
		[read, { ...answer, phase: "commentary" }],
		[read, { ...answer, phase: "partial_answer" }],
		[answer, read],
		[read, answer, item(A, 1, 2)],
	]) {
		const server = new EventEmitter();
		server.call = async (method) => {
			if (method === "thread/start") return { thread: { id: "t" } };
			if (method === "mcpServerStatus/list") return inventory("local");
			for (const item of items)
				server.emit("notice", { method: "item/completed", params: { threadId: "t", turnId: "u", item } });
			server.emit("notice", {
				method: "turn/completed",
				params: { threadId: "t", turn: { id: "u", status: "completed" } },
			});
			return { turn: { id: "u" } };
		};
		const errors = [],
			summaries = [];
		const queue = new RoomQueue(makeReader(server, alias, "/tmp", { bind: () => "local" }), {
			debounce: 1,
			onError: (_, error) => errors.push(error),
			onSummary: (_, text) => summaries.push(text),
		});
		queue.add(A, 0);
		queue.push(A, 1);
		await queue.finish(A, new AbortController().signal);
		assert.equal(queue.cursor(A), 0);
		assert.deepEqual(summaries, []);
		assert.match(errors[0].message, /no final summary/);
	}
});
