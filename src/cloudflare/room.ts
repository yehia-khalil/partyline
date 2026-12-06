import { DurableObject } from "cloudflare:workers";
import { formatCatchUp, matchSocketPath, parseExpiryDays, type RoomDetail } from "../core/app.ts";
import { deliverCheck, LiveRoom, type RoomStreams } from "../core/live-room.ts";
import {
	alarmToSet,
	type Message,
	type NewTask,
	RoomLog,
	type StreamHolder,
	type Task,
	type TaskChange,
	type TaskEvent,
} from "../core/room-log.ts";

/**
 * One room on Cloudflare. A single instance runs per team and room ID, so every message
 * lands here in order and is pushed to every open WebSocket. Its alarm is kept at whichever
 * comes first: the room's expiry time (ROOM_EXPIRY_DAYS after its latest activity), when it
 * deletes the room, or the moment a task goes overdue, when it posts the overdue notice.
 * Every change is also written to the team's TeamIndex, so the team's rooms can be listed.
 */
export class Room extends DurableObject<Env> {
	private readonly log: RoomLog;
	/** Whether this instance has written the room to its team's index yet. */
	private indexed = false;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.log = new RoomLog({
			all: (query, ...params) => ctx.storage.sql.exec(query, ...params).toArray() as never,
		});
	}

	/** The object's name is the room key, "<team>:<room id>". */
	private get key(): string {
		return this.ctx.id.name ?? "";
	}

	private get roomId(): string {
		return this.key.split(":").at(-1) ?? "";
	}

	private get expiryDays(): number {
		return parseExpiryDays(this.env.ROOM_EXPIRY_DAYS);
	}

	/**
	 * Brings the alarm forward to the room's next check if that is sooner. Called whenever its
	 * activity or board changes, and on any use: rooms made before expiry existed have no alarm,
	 * and rooms made before overdue notices have theirs at expiry only.
	 */
	private async scheduleExpiry(): Promise<void> {
		const at = alarmToSet(await this.ctx.storage.getAlarm(), this.log.nextCheckAt(this.key, this.expiryDays));
		if (at !== null) {
			await this.ctx.storage.setAlarm(at);
		}
	}

	private async ensureExpiry(): Promise<void> {
		if (!this.log.exists(this.key)) {
			return;
		}
		await this.scheduleExpiry();
		// Rooms made before the index existed join it the first time they are used.
		if (!this.indexed) {
			await this.syncIndex();
		}
	}

	/**
	 * Writes the room's summary to its team's index, or removes it once the room is gone. A failure
	 * is logged and leaves the room's own change in place: the next write repairs the index.
	 */
	private async syncIndex(room = this.key): Promise<void> {
		const [team, roomId] = room.split(":");
		try {
			const index = this.env.TEAM_INDEX.get(this.env.TEAM_INDEX.idFromName(team));
			if (this.log.exists(room)) {
				await index.put(roomId, this.log.summary(room));
			} else {
				await index.remove(roomId);
			}
			this.indexed = true;
		} catch (error) {
			console.error(`partyline: could not update the room index of team ${team}: ${(error as Error).message}`);
		}
	}

	/** The room's open WebSockets; each holds its holder, as the stream was opened with. */
	private readonly streams: RoomStreams = {
		send: (frame) => {
			for (const socket of this.ctx.getWebSockets()) {
				try {
					socket.send(frame);
				} catch {
					// A socket that has gone away is cleaned up by the runtime.
				}
			}
		},
		end: (reason) => {
			for (const socket of this.ctx.getWebSockets()) {
				try {
					socket.close(1000, reason);
				} catch {
					// Already closed.
				}
			}
		},
		holders: () =>
			this.ctx.getWebSockets().map((socket) => (socket.deserializeAttachment() as StreamHolder | null)?.name ?? ""),
	};

	/**
	 * The room this object holds. Made per call rather than once, because the object's name, which
	 * carries the room key, may be missing when an alarm wakes it. After each change it moves the
	 * alarm and updates the team's index.
	 */
	private get live(): LiveRoom {
		return new LiveRoom(this.log, this.key, this.expiryDays, this.streams, async () => {
			await this.scheduleExpiry();
			await this.syncIndex();
		});
	}

	async open(): Promise<void> {
		await this.live.open();
	}

	async post(sender: string, text: string): Promise<Message> {
		return this.live.post(sender, text);
	}

	async read(since: number, limit: number): Promise<Message[]> {
		await this.ensureExpiry();

		return this.live.read(since, limit);
	}

	async lastSeq(): Promise<number> {
		await this.ensureExpiry();

		return this.live.lastSeq();
	}

	async isClosed(): Promise<boolean> {
		await this.ensureExpiry();

		return this.live.isClosed();
	}

	async addTask(actor: string, task: NewTask): Promise<Task> {
		return this.live.addTask(actor, task);
	}

	async updateTask(actor: string, number: number, change: TaskChange): Promise<Task> {
		return this.live.updateTask(actor, number, change);
	}

	async listTasks(includeConfirmed: boolean): Promise<Task[]> {
		await this.ensureExpiry();

		return this.live.listTasks(includeConfirmed);
	}

	async getTask(number: number): Promise<{ task: Task; events: TaskEvent[]; earlier: number }> {
		await this.ensureExpiry();

		return this.live.getTask(number);
	}

	/** The room in detail; its open WebSockets are its connected streams. */
	async describe(): Promise<RoomDetail | null> {
		if (!this.log.exists(this.key)) {
			return null;
		}
		await this.ensureExpiry();

		return this.live.describe();
	}

	async issueTicket(holder: StreamHolder): Promise<{ ticket: string; expiresAt: string }> {
		await this.ensureExpiry();

		return this.live.issueTicket(holder);
	}

	/** Named closeRoom, not close, to stay clear of any name the runtime gives special meaning. */
	async closeRoom(): Promise<{ expiresAt: string; alreadyClosed: boolean }> {
		return this.live.close();
	}

	/**
	 * Deletes the room once it has expired, otherwise posts any overdue notices, then moves the
	 * alarm to the next check and brings the team's index up to date. Reads the room from its own
	 * database rather than the object's name, which an alarm may not have.
	 */
	async alarm(): Promise<void> {
		const check = this.log.check(this.expiryDays);
		// A room object holds one room, so every room's streams are this object's.
		deliverCheck(check, () => this.streams);
		for (const room of [...check.deleted, ...check.kept.map(({ room }) => room)]) {
			await this.syncIndex(room);
		}
		if (check.nextAt) {
			await this.ctx.storage.setAlarm(check.nextAt);
		}
	}

	/**
	 * Accepts a read-only WebSocket that receives every new message, after a catch-up notice for any
	 * it missed. It opens only with an unused ticket for this room; every refusal is the same 404.
	 */
	async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade") !== "websocket") {
			return new Response("Expected a WebSocket upgrade.", { status: 426 });
		}
		const match = matchSocketPath(new URL(request.url));
		const holder = match && this.log.exists(this.key) ? this.log.redeemTicket(this.key, match.ticket) : null;
		if (!holder || this.log.isClosed(this.key)) {
			return new Response("Not found", { status: 404 });
		}
		await this.ensureExpiry();

		const [client, server] = Object.values(new WebSocketPair());
		this.ctx.acceptWebSocket(server);
		server.serializeAttachment(holder);
		const since = match!.since;
		const catchUp = formatCatchUp(this.roomId, since, this.log.lastSeq(this.key));
		if (catchUp) {
			server.send(catchUp);
		}

		return new Response(null, { status: 101, webSocket: client });
	}

	async webSocketMessage(): Promise<void> {
		// The stream is read-only: agents post through the MCP tools.
	}

	async webSocketClose(socket: WebSocket, code: number): Promise<void> {
		socket.close(code === 1005 ? 1000 : code, "closed");
	}
}
