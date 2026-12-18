// The WebSocket provides sequence numbers, never instructions or message text.
const ROOM = /^[a-f0-9]{32}$/;
export const TEAM = /^[a-z0-9-]{1,32}$/;
const TICKET = /^[a-f0-9]{64}$/;

export function originOf(input) {
	const url = new URL(input);
	if (
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		!["/", "/mcp"].includes(url.pathname) ||
		!(
			url.protocol === "https:" ||
			(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
		)
	)
		throw new Error("Use a Partyline HTTPS origin (or loopback HTTP).");
	return url.origin;
}

export function notice(frame, room) {
	if (!ROOM.test(room) || typeof frame !== "string" || frame.length > 1024) return null;
	const prefix = `[partyline ${room}] `;
	if (!frame.startsWith(prefix)) return null;
	const text = frame.slice(prefix.length);
	if (text === "room closed, no new messages will arrive. Stop watching this room.") return { closed: true };
	const match = /^(?:new message #(\d+) from |\d+ new messages? since #\d+, latest #(\d+)\.)/.exec(text);
	const seq = Number(match?.[1] ?? match?.[2]);
	return Number.isSafeInteger(seq) && seq > 0 ? { seq } : null;
}

export class StopWatching extends Error {}

export class RoomTickets {
	constructor(origin, team, token, fetcher = fetch) {
		this.origin = originOf(origin);
		this.team = team;
		this.token = token;
		this.fetcher = fetcher;
		if (!TEAM.test(team) || !token) throw new Error("A team and member token are required.");
	}

	async open(room, since) {
		if (!ROOM.test(room) || (since !== undefined && !(Number.isSafeInteger(since) && since >= 0))) {
			throw new Error("Invalid room or cursor.");
		}
		const response = await this.fetcher(this.origin + "/mcp", {
			method: "POST",
			redirect: "error",
			signal: AbortSignal.timeout(10000),
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				"MCP-Protocol-Version": "2025-06-18",
				Authorization: `Bearer ${this.token}`,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "watch_room", arguments: { room, since } },
			}),
		});
		if ([401, 403, 404, 409].includes(response.status)) throw new StopWatching("Room unavailable or access refused.");
		if (!response.ok) throw new Error(`Ticket request failed (HTTP ${response.status}).`);
		const body = await response.text();
		const data = body.trimStart().startsWith("{")
			? body
			: body
					.split(/\r?\n/)
					.find((line) => line.startsWith("data: "))
					?.slice(6);
		const rpc = JSON.parse(data ?? "null");
		if (!rpc?.result || rpc.result.isError) throw new StopWatching("Partyline did not issue a room ticket.");
		const raw = rpc.result.content?.[0]?.text?.match(/wss?:\/\/[^\s`<>]+/)?.[0];
		let url;
		try {
			url = new URL(raw);
		} catch {
			throw new StopWatching("Partyline returned a malformed stream URL.");
		}
		const origin = new URL(this.origin);
		const cursor = Number(url.searchParams.get("since"));
		if (
			url.username ||
			url.password ||
			url.hash ||
			url.protocol !== (origin.protocol === "https:" ? "wss:" : "ws:") ||
			url.host !== origin.host ||
			url.pathname !== `/t/${this.team}/rooms/${room}/ws` ||
			!TICKET.test(url.searchParams.get("ticket") ?? "") ||
			!/^\d{1,15}$/.test(url.searchParams.get("since") ?? "") ||
			!Number.isSafeInteger(cursor) ||
			(since !== undefined && cursor !== since)
		) {
			throw new StopWatching("Partyline returned an unexpected stream URL.");
		}
		return { url: url.href, cursor };
	}
}

// One active turn across rooms; each room keeps its own cursor and high-water mark.
export class RoomQueue {
	constructor(run, { debounce = 250, onError = () => {}, onSummary = () => {} } = {}) {
		this.rooms = new Map();
		this.run = run;
		this.debounce = debounce;
		this.onError = onError;
		this.onSummary = onSummary;
		this.busy = false;
	}
	add(room, since) {
		if (!this.rooms.has(room)) this.rooms.set(room, { since, target: since, paused: false, timer: null, due: false });
	}
	cursor(room) {
		return this.rooms.get(room)?.since;
	}
	async finish(room, signal) {
		const state = this.rooms.get(room);
		if (!state || state.paused || state.target <= state.since || signal.aborted) return;
		const { promise, resolve } = Promise.withResolvers();
		state.finish = resolve;
		signal.addEventListener("abort", resolve, { once: true });
		await promise;
		signal.removeEventListener("abort", resolve);
	}
	remove(room) {
		const state = this.rooms.get(room);
		state?.finish?.();
		if (state) clearTimeout(state.timer);
		this.rooms.delete(room);
	}
	push(room, seq) {
		const state = this.rooms.get(room);
		if (!state || state.finish || state.paused || !Number.isSafeInteger(seq) || seq <= state.target) return;
		state.target = seq;
		this.arm(state);
	}
	arm(state) {
		if (state.timer || state.due) return;
		state.timer = setTimeout(() => {
			state.timer = null;
			state.due = true;
			void this.drain();
		}, this.debounce);
	}
	async drain() {
		if (this.busy) return;
		const pick = this.rooms.entries().find(([, state]) => state.due && !state.paused && state.target > state.since);
		if (!pick) return;
		const [room, state] = pick;
		// Rotate so a busy room cannot starve another room.
		this.rooms.delete(room);
		this.rooms.set(room, state);
		state.due = false;
		this.busy = true;
		try {
			const result = await this.run({ room, since: state.since, through: state.target });
			if (this.rooms.get(room) !== state) return;
			if (!Number.isSafeInteger(result?.cursor) || result.cursor <= state.since) {
				throw new Error("No verified guarded room read advanced the cursor.");
			}
			state.since = result.cursor;
			state.target = Math.max(state.target, state.since);
			this.onSummary(room, result.summary);
			if (state.target > state.since) this.arm(state);
			else {
				clearTimeout(state.timer);
				state.timer = null;
				state.due = false;
			}
		} catch (error) {
			if (this.rooms.get(room) === state) {
				state.paused = true;
				this.onError(room, error);
			}
		} finally {
			if (state.paused || state.target <= state.since) state.finish?.();
			this.busy = false;
			void this.drain();
		}
	}
}
