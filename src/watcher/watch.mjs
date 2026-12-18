import { openGateway } from "./gateway.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { connectCodex, makeReader } from "./app-server.mjs";
import { RoomQueue, RoomTickets, StopWatching, TEAM, notice } from "./rooms.mjs";

const safe = (text) =>
	String(text ?? "")
		.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ")
		.slice(0, 4000);

export async function watch({
	room,
	tickets,
	queue,
	signal,
	log = () => {},
	openSocket = (url) =>
		new WebSocket(url, {
			handshakeTimeout: 10000,
			maxPayload: 4096,
			followRedirects: false,
		}),
}) {
	let delay = 400;
	while (!signal.aborted) {
		try {
			const { url, cursor } = await tickets.open(room, queue.cursor(room));
			if (signal.aborted) return;
			queue.add(room, cursor);
			const outcome = await new Promise((resolve) => {
				const ws = openSocket(url);
				let alive = true;
				let finished = false;
				const finish = (reason) => {
					if (finished) return;
					finished = true;
					clearInterval(ping);
					signal.removeEventListener("abort", abort);
					ws.terminate();
					resolve(reason);
				};
				const abort = () => finish("abort");
				const ping = setInterval(() => {
					if (ws.readyState !== WebSocket.OPEN) return;
					if (!alive) return finish("disconnect");
					alive = false;
					ws.ping();
				}, 15000);
				signal.addEventListener("abort", abort, { once: true });
				ws.on("open", () => {
					log("watching", room);
				});
				ws.on("pong", () => {
					alive = true;
				});
				ws.on("error", () => finish("disconnect"));
				ws.on("close", (_code, reason) => finish(reason.toString() === "room closed" ? "closed" : "disconnect"));
				ws.on("message", (frame, binary) => {
					if (finished || binary) return;
					const event = notice(frame.toString("utf8"), room);
					if (event?.closed) return finish("closed");
					if (event?.seq) {
						delay = 400;
						queue.push(room, event.seq);
					}
				});
				if (signal.aborted) abort();
			});
			if (outcome === "closed") {
				await queue.finish(room, signal);
				log("closed", room);
				return;
			}
			if (outcome === "abort") return;
		} catch (error) {
			if (error instanceof StopWatching) {
				await queue.finish(room, signal);
				log("unavailable", room);
				return;
			}
		}
		log("reconnecting", room);
		try {
			await sleep(delay, undefined, { signal });
		} catch {
			return;
		}
		delay = Math.min(delay * 2, 15000);
	}
}

function argumentsFor(args) {
	const skipCodex = args[0] === "--observe";
	const input = skipCodex ? args.slice(1) : args;
	const [origin, team, ...rooms] = input;
	if (
		!origin ||
		!team ||
		!TEAM.test(team) ||
		!rooms.length ||
		rooms.length > 16 ||
		!rooms.every((room) => /^[a-f0-9]{32}$/.test(room))
	) {
		throw new Error("Usage: node src/watcher/watch.mjs [--observe] <origin> <team> <room-id> [more room IDs]");
	}
	return { origin, team, rooms: [...new Set(rooms)], skipCodex };
}

async function main() {
	const { origin, team, rooms, skipCodex } = argumentsFor(process.argv.slice(2));
	const token = process.env[`PARTYLINE_${team.toUpperCase().replaceAll("-", "_")}_TOKEN`];
	const tickets = new RoomTickets(origin, team, token);
	const stop = new AbortController();
	for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, () => stop.abort());
	const alias = `partyline-${team}`;
	const cwd = skipCodex ? null : await mkdtemp(join(tmpdir(), "partyline-watcher-"));
	let codex, gateway;
	try {
		if (!skipCodex) {
			gateway = await openGateway(tickets.origin, token);
			codex = await connectCodex(alias, gateway);
		}
		codex?.once("closed", (error) => {
			if (!stop.signal.aborted) {
				console.error(safe(error.message));
				process.exitCode = 1;
			}
			stop.abort();
		});
		const run = skipCodex
			? async ({ through }) => ({ cursor: through, summary: `notice through #${through}` })
			: makeReader(codex, alias, cwd, gateway);
		const queue = new RoomQueue(run, {
			onSummary: (room, summary) => console.log(`[${room}] ${safe(summary ?? "Room read verified.")}`),
			onError: (room, error) => {
				console.error(`[${room}] paused: ${safe(error.message)}`);
				process.exitCode = 1;
			},
		});
		await Promise.all(
			rooms.map(async (room) => {
				await watch({ room, tickets, queue, signal: stop.signal, log: (event, id) => console.log(`[${id}] ${event}`) });
				queue.remove(room);
			}),
		);
	} finally {
		stop.abort();
		codex?.close();
		gateway?.close();
		if (cwd) await rm(cwd, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch((error) => {
		console.error(safe(error.message));
		process.exitCode = 1;
	});
}
