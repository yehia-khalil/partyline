/**
 * partyline on Node: one process, rooms in a SQLite file, room streams over WebSockets.
 *
 * Environment:
 *   TEAMS       JSON object of team name to its members and viewers, each name to token (required)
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
import {
	describeRoom,
	formatCatchUp,
	formatClosed,
	formatPush,
	handleRequest,
	listTeamRooms,
	matchSocketPath,
	parseExpiryDays,
	parseTeams,
	type Rooms,
	roomKey,
} from "../core/app.ts";
import { alarmToSet, type Message, RoomLog, type SqlValue } from "../core/room-log.ts";
import type { WebAssets } from "../core/web.ts";

const port = Number(process.env.PORT ?? 8787);
const dataDir = process.env.DATA_DIR ?? "./data";

try {
	parseTeams(process.env.TEAMS);
} catch (error) {
	console.error(
		`partyline: ${(error as Error).message} Set it like TEAMS='{"core":{"members":{"alice-claude":"<64-character token>"}}}'.`,
	);
	process.exit(1);
}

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
const log = new RoomLog({
	all: <Row>(query: string, ...params: SqlValue[]) => db.prepare(query).all(...params) as Row[],
});

// The people's page as Vite builds it from src/web (npm run build).
const webFile = (name: string) => readFileSync(new URL(`../../dist/web/${name}`, import.meta.url), "utf8");
const assets: WebAssets = { html: webFile("index.html"), css: webFile("app.css"), script: webFile("app.js") };

/** Each room's open streams, with the name of whoever holds each one. */
const listeners = new Map<string, Map<WebSocket, string>>();

/** Ends a room's open streams, after an optional last frame. */
function endStreams(key: string, frame: string | null, reason: string): void {
	for (const socket of listeners.get(key)?.keys() ?? []) {
		if (frame) {
			socket.send(frame);
		}
		socket.close(1000, reason);
	}
	listeners.delete(key);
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
	const { deleted, kept, nextAt } = log.check(expiryDays);
	for (const key of deleted) {
		endStreams(key, null, "room expired");
	}
	for (const { room, notices } of kept) {
		const [team, roomId] = room.split(":");
		for (const message of notices) {
			push(team, roomId, message);
		}
	}
	setCheck(nextAt?.getTime() ?? Date.now() + MAX_CHECK_DELAY_MS);
}

/** Brings the next check forward after a room's activity or board changes, if the room needs one sooner. */
function checkSooner(team: string, roomId: string): void {
	const key = roomKey(team, roomId);
	if (!log.exists(key)) {
		return;
	}
	const at = alarmToSet(nextCheck?.at ?? null, log.nextCheckAt(key, expiryDays));
	if (at !== null) {
		setCheck(at);
	}
}

/** Pushes the notice for a new message, including a board line, to the room's open streams. */
function push(team: string, roomId: string, message: Message): void {
	const pushed = formatPush(roomId, message);
	for (const socket of listeners.get(roomKey(team, roomId))?.keys() ?? []) {
		socket.send(pushed);
	}
}

const rooms: Rooms = {
	async open(team, roomId) {
		log.open(roomKey(team, roomId));
		checkSooner(team, roomId);
	},
	async post(team, roomId, sender, text): Promise<Message> {
		const message = log.post(roomKey(team, roomId), sender, text);
		push(team, roomId, message);
		checkSooner(team, roomId);

		return message;
	},
	async read(team, roomId, since, limit) {
		return log.read(roomKey(team, roomId), since, limit);
	},
	async lastSeq(team, roomId) {
		return log.lastSeq(roomKey(team, roomId));
	},
	async close(team, roomId) {
		const key = roomKey(team, roomId);
		const { alreadyClosed } = log.close(key);
		endStreams(key, formatClosed(roomId), "room closed");
		checkSooner(team, roomId);

		return { expiresAt: log.expiresAt(key, expiryDays).toISOString(), alreadyClosed };
	},
	async isClosed(team, roomId) {
		return log.isClosed(roomKey(team, roomId));
	},
	async addTask(team, roomId, actor, task) {
		const added = log.addTask(roomKey(team, roomId), actor, task);
		push(team, roomId, added.message);
		checkSooner(team, roomId);

		return added.task;
	},
	async updateTask(team, roomId, actor, number, change) {
		const { task, messages } = log.updateTask(roomKey(team, roomId), actor, number, change);
		for (const message of messages) {
			push(team, roomId, message);
		}
		checkSooner(team, roomId);

		return task;
	},
	async listTasks(team, roomId, includeConfirmed) {
		return log.listTasks(roomKey(team, roomId), includeConfirmed);
	},
	async getTask(team, roomId, number) {
		return log.getTask(roomKey(team, roomId), number);
	},
	async listRooms(team) {
		return listTeamRooms(log, team, expiryDays);
	},
	async describeRoom(team, roomId) {
		const key = roomKey(team, roomId);

		return describeRoom(log, key, expiryDays, [...(listeners.get(key)?.values() ?? [])]);
	},
	async issueTicket(team, roomId, holder) {
		return log.issueTicket(roomKey(team, roomId), holder);
	},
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
		const response = await handleRequest(toWebRequest(request, origin), rooms, process.env.TEAMS, origin, assets);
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

const sockets = new WebSocketServer({ noServer: true });

// A stream opens only with an unused ticket for its room. Every refusal, a missing room included,
// is the same 404, so a refusal says nothing about whether the room exists.
server.on("upgrade", (request, socket, head) => {
	const match = matchSocketPath(new URL(request.url ?? "/", "http://localhost"));
	const key = match ? roomKey(match.team, match.roomId) : null;
	const holder = key && log.exists(key) ? log.redeemTicket(key, match!.ticket) : null;
	if (!key || !holder || log.isClosed(key)) {
		socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
		return;
	}

	sockets.handleUpgrade(request, socket, head, (ws) => {
		const set = listeners.get(key) ?? new Map<WebSocket, string>();
		set.set(ws, holder.name);
		listeners.set(key, set);
		const catchUp = formatCatchUp(match!.roomId, match!.since, log.lastSeq(key));
		if (catchUp) {
			ws.send(catchUp);
		}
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
