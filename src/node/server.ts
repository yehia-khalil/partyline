/**
 * partyline on Node: one process, rooms in a SQLite file, room streams over WebSockets.
 *
 * Environment:
 *   TEAMS       JSON object of team name to its members and viewers, each name to token
 *   ADMIN_TOKEN host credential to enable managed teams
 *   ROOM_EXPIRY_DAYS  days after its latest activity a room is deleted (default 30)
 *   PORT        port to listen on (default 8787)
 *   DATA_DIR    where partyline.db lives (default ./data)
 *   PUBLIC_URL  the https:// address agents reach it on, when behind a proxy
 *               (default: worked out from each request)
 *
 * Run a single instance: rooms and their live streams live in this process.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { type WebSocket, WebSocketServer } from "ws";
import { handleRequest, parseExpiryDays } from "../core/app.ts";
import { openDirectory } from "../core/directory.ts";
import { deliverCheck, LiveRoom, type RoomStreams } from "../core/live-room.ts";
import { alarmToSet, RoomLog, type SqlValue } from "../core/room-log.ts";
import { listTeamRooms, type Rooms, roomKey } from "../core/rooms.ts";
import { matchSocketPath } from "../core/streams.ts";
import type { WebAssets } from "../core/web.ts";

const port = Number(process.env.PORT ?? 8787);
const dataDir = process.env.DATA_DIR ?? "./data";

let expiryDays: number;
try {
	expiryDays = parseExpiryDays(process.env.ROOM_EXPIRY_DAYS);
} catch (error) {
	console.error(`partyline: ${(error as Error).message}`);
	process.exit(1);
}

mkdirSync(dataDir, { recursive: true });
const db = new DatabaseSync(join(dataDir, "partyline.db"));
db.exec("PRAGMA journal_mode = WAL");
db.exec("CREATE TABLE IF NOT EXISTS directory (id INTEGER PRIMARY KEY, data TEXT NOT NULL)");
const directory = await openDirectory(
	{
		read() {
			const row = db.prepare("SELECT data FROM directory WHERE id=1").get();
			return row ? JSON.parse(String(row.data)) : null;
		},
		write(state) {
			db.prepare("INSERT OR REPLACE INTO directory(id,data) VALUES(1,?)").run(JSON.stringify(state));
		},
	},
	process.env.TEAMS,
	process.env.ADMIN_TOKEN,
).catch((error) => {
	console.error("partyline:", error.message);
	process.exit(1);
});
const log = new RoomLog({
	all: <Row>(query: string, ...params: SqlValue[]) => db.prepare(query).all(...params) as Row[],
});

// The people's page as Vite builds it from src/web (npm run build).
const webFile = (name: string) => readFileSync(new URL(`../../dist/web/${name}`, import.meta.url), "utf8");
const assets: WebAssets = { html: webFile("index.html"), css: webFile("app.css"), script: webFile("app.js") };

/** Each room's open streams, with the name of whoever holds each one. */
const listeners = new Map<string, Map<WebSocket, string>>();

/** A room's open streams, as LiveRoom and the room check reach them. */
function streamsOf(key: string): RoomStreams {
	return {
		send(frame) {
			for (const socket of listeners.get(key)?.keys() ?? []) {
				socket.send(frame);
			}
		},
		end(reason) {
			for (const socket of listeners.get(key)?.keys() ?? []) {
				socket.close(1000, reason);
			}
			listeners.delete(key);
		},
		holders() {
			return [...(listeners.get(key)?.values() ?? [])];
		},
	};
}

/**
 * The longest the server waits between checks. setTimeout can't wait longer than about 24.8 days
 * (a room expires 30 days after its activity by default), and an hourly check also catches up
 * after the machine sleeps or its clock changes.
 */
const MAX_CHECK_DELAY_MS = 60 * 60 * 1000;

/** The pending check: its timer and the time it was asked to run at. */
let nextCheck: { timer: NodeJS.Timeout; at: number } | null = null;

/** Sets the next check to run at `at`, within MAX_CHECK_DELAY_MS, replacing any pending one. */
function setCheck(at: number): void {
	if (nextCheck) {
		clearTimeout(nextCheck.timer);
	}
	const delay = Math.min(Math.max(at - Date.now(), 1000), MAX_CHECK_DELAY_MS);
	const timer = setTimeout(checkRooms, delay);
	timer.unref();
	nextCheck = { timer, at };
}

/**
 * Deletes every room idle for longer than ROOM_EXPIRY_DAYS, posts the notice for every task that
 * has gone overdue in the rooms left, then sets the next check for when a room next needs one.
 * Runs at startup, then whenever its timer fires.
 */
function checkRooms(): void {
	const check = log.check(expiryDays);
	deliverCheck(check, streamsOf);
	setCheck(check.nextAt?.getTime() ?? Date.now() + MAX_CHECK_DELAY_MS);
}

/** Brings the next check forward after a room's activity or board changes, if the room needs one sooner. */
function checkSooner(key: string): void {
	if (!log.exists(key)) {
		return;
	}
	const at = alarmToSet(nextCheck?.at ?? null, log.nextCheckAt(key, expiryDays));
	if (at !== null) {
		setCheck(at);
	}
}

/** One room over the shared database. Cheap: it only holds references to what already exists. */
function room(team: string, roomId: string): LiveRoom {
	const key = roomKey(team, roomId);

	return new LiveRoom(log, key, expiryDays, streamsOf(key), () => checkSooner(key));
}

const rooms: Rooms = {
	open: async (team, roomId) => room(team, roomId).open(),
	post: async (team, roomId, sender, text) => room(team, roomId).post(sender, text),
	read: async (team, roomId, since, limit) => room(team, roomId).read(since, limit),
	lastSeq: async (team, roomId) => room(team, roomId).lastSeq(),
	close: async (team, roomId, actor) => room(team, roomId).close(actor),
	isClosed: async (team, roomId) => room(team, roomId).isClosed(),
	addTask: async (team, roomId, actor, task) => room(team, roomId).addTask(actor, task),
	updateTask: async (team, roomId, actor, number, change) => room(team, roomId).updateTask(actor, number, change),
	listTasks: async (team, roomId, includeConfirmed) => room(team, roomId).listTasks(includeConfirmed),
	getTask: async (team, roomId, number) => room(team, roomId).getTask(number),
	listRooms: async (team) => listTeamRooms(log, team, expiryDays),
	describeRoom: async (team, roomId) => room(team, roomId).describe(),
	issueTicket: async (team, roomId, holder) => room(team, roomId).issueTicket(holder),
};

function originOf(request: IncomingMessage): string {
	if (process.env.PUBLIC_URL) {
		return process.env.PUBLIC_URL.replace(/\/$/, "");
	}
	const proto = String(request.headers["x-forwarded-proto"] ?? "http")
		.split(",")[0]
		.trim();

	return `${proto}://${request.headers.host ?? `localhost:${port}`}`;
}

function toWebRequest(request: IncomingMessage, origin: string): Request {
	const headers = new Headers();
	for (const [name, value] of Object.entries(request.headers)) {
		if (value !== undefined) {
			headers.set(name, Array.isArray(value) ? value.join(", ") : value);
		}
	}
	const hasBody = request.method !== "GET" && request.method !== "HEAD";

	return new Request(new URL(request.url ?? "/", origin), {
		method: request.method,
		headers,
		body: hasBody ? (Readable.toWeb(request) as ReadableStream) : undefined,
		duplex: "half",
	} as RequestInit);
}

async function send(response: Response, out: ServerResponse): Promise<void> {
	out.writeHead(response.status, Object.fromEntries(response.headers));
	if (response.body) {
		for await (const chunk of response.body) {
			out.write(chunk);
		}
	}
	out.end();
}

const server = createServer(async (request, out) => {
	try {
		const origin = originOf(request);
		const response = await handleRequest(toWebRequest(request, origin), rooms, directory, origin, assets);
		await send(response ?? new Response("Not found", { status: 404 }), out);
	} catch (error) {
		console.error(error);
		if (!out.headersSent) {
			out.writeHead(500).end("Internal error");
		} else {
			out.end();
		}
	}
});

// A stream only carries notices to the client, so it reads nothing bigger than a close frame.
const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 });

// A stream opens only with an unused ticket for its room. Every refusal, a missing room included,
// is the same 404, so a refusal says nothing about whether the room exists.
// Nothing a client sends here may throw out of the handler: an error on the raw socket, an
// unparseable path or a bad frame on an open stream would otherwise stop the whole server.
server.on("upgrade", (request, socket, head) => {
	socket.on("error", () => socket.destroy());
	let match: ReturnType<typeof matchSocketPath>;
	let live: LiveRoom | null = null;
	let holder: ReturnType<LiveRoom["admit"]> = null;
	try {
		match = matchSocketPath(new URL(request.url ?? "/", "http://localhost"));
		live = match ? room(match.team, match.roomId) : null;
		holder = match && live ? live.admit(match.ticket) : null;
	} catch {
		match = null;
	}
	if (!match || !live || !holder) {
		socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
		return;
	}

	const key = roomKey(match.team, match.roomId);
	sockets.handleUpgrade(request, socket, head, (ws) => {
		const set = listeners.get(key) ?? new Map<WebSocket, string>();
		set.set(ws, holder.name);
		listeners.set(key, set);
		const catchUp = live.catchUp(match.since);
		if (catchUp) {
			ws.send(catchUp);
		}
		ws.on("error", () => ws.terminate());
		ws.on("close", () => {
			set.delete(ws);
			if (set.size === 0) {
				listeners.delete(key);
			}
		});
	});
});

checkRooms();

server.listen(port, () => console.log(`partyline listening on :${port}, data in ${dataDir}`));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, () => {
		if (nextCheck) {
			clearTimeout(nextCheck.timer);
		}
		sockets.clients.forEach((ws) => ws.close(1001, "server shutting down"));
		server.close(() => {
			db.close();
			process.exit(0);
		});
	});
}
