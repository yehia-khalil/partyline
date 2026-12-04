import { DurableObject } from "cloudflare:workers";
import {
	describeRoom,
	formatCatchUp,
	formatClosed,
	formatPush,
	matchSocketPath,
	parseExpiryDays,
	type RoomDetail,
} from "../core/app.ts";
import {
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

	/** Moves the alarm to the room's next check. Called whenever its activity or board changes. */
	private async scheduleExpiry(): Promise<void> {
		await this.ctx.storage.setAlarm(this.log.nextCheckAt(this.key, this.expiryDays).getTime());
	}

	/**
	 * Rooms made before expiry existed have no alarm, and rooms made before overdue notices have
	 * theirs at expiry only: any room that is used gets its alarm moved earlier if it needs to be.
	 */
	private async ensureExpiry(): Promise<void> {
		if (!this.log.exists(this.key)) {
			return;
		}
		const alarm = await this.ctx.storage.getAlarm();
		if (alarm === null || alarm > this.log.nextCheckAt(this.key, this.expiryDays).getTime()) {
			await this.scheduleExpiry();
		}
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

	private send(frame: string): void {
		for (const socket of this.ctx.getWebSockets()) {
			try {
				socket.send(frame);
			} catch {
				// A socket that has gone away is cleaned up by the runtime.
			}
		}
	}

	private endStreams(reason: string): void {
		for (const socket of this.ctx.getWebSockets()) {
			try {
				socket.close(1000, reason);
			} catch {
				// Already closed.
			}
		}
	}

	async open(): Promise<void> {
		this.log.open(this.key);
		await this.scheduleExpiry();
		await this.syncIndex();
	}

	async post(sender: string, text: string): Promise<Message> {
		const message = this.log.post(this.key, sender, text);
		this.send(formatPush(this.roomId, message));
		await this.scheduleExpiry();
		await this.syncIndex();

		return message;
	}

	async read(since: number, limit: number): Promise<Message[]> {
		await this.ensureExpiry();

		return this.log.read(this.key, since, limit);
	}

	async lastSeq(): Promise<number> {
		await this.ensureExpiry();

		return this.log.lastSeq(this.key);
	}

	async isClosed(): Promise<boolean> {
		await this.ensureExpiry();

		return this.log.isClosed(this.key);
	}

	async addTask(actor: string, task: NewTask): Promise<Task> {
		const added = this.log.addTask(this.key, actor, task);
		this.send(formatPush(this.roomId, added.message));
		await this.scheduleExpiry();
		await this.syncIndex();

		return added.task;
	}

	async updateTask(actor: string, number: number, change: TaskChange): Promise<Task> {
		const { task, messages } = this.log.updateTask(this.key, actor, number, change);
		for (const message of messages) {
			this.send(formatPush(this.roomId, message));
		}
		await this.scheduleExpiry();
		await this.syncIndex();

		return task;
	}

	async listTasks(includeConfirmed: boolean): Promise<Task[]> {
		await this.ensureExpiry();

		return this.log.listTasks(this.key, includeConfirmed);
	}

	async getTask(number: number): Promise<{ task: Task; events: TaskEvent[]; earlier: number }> {
		await this.ensureExpiry();

		return this.log.getTask(this.key, number);
	}

	/** The room in detail; its open WebSockets are its connected streams, each holding its holder's name. */
	async describe(): Promise<RoomDetail | null> {
		if (!this.log.exists(this.key)) {
			return null;
		}
		await this.ensureExpiry();
		const connected = this.ctx
			.getWebSockets()
			.map((socket) => (socket.deserializeAttachment() as StreamHolder | null)?.name ?? "");

		return describeRoom(this.log, this.key, this.expiryDays, connected);
	}

	async issueTicket(holder: StreamHolder): Promise<{ ticket: string; expiresAt: string }> {
		await this.ensureExpiry();

		return this.log.issueTicket(this.key, holder);
	}

	/** Named closeRoom, not close, to stay clear of any name the runtime gives special meaning. */
	async closeRoom(): Promise<{ expiresAt: string; alreadyClosed: boolean }> {
		const { alreadyClosed } = this.log.close(this.key);
		this.send(formatClosed(this.roomId));
		this.endStreams("room closed");
		await this.scheduleExpiry();
		await this.syncIndex();

		return { expiresAt: this.log.expiresAt(this.key, this.expiryDays).toISOString(), alreadyClosed };
	}

	/**
	 * Deletes the room once it has expired, otherwise posts any overdue notices, then moves the
	 * alarm to the next check and brings the team's index up to date. Reads the room from its own
	 * database rather than the object's name, which an alarm may not have.
	 */
	async alarm(): Promise<void> {
		const days = this.expiryDays;
		for (const room of this.log.expired(new Date(), days)) {
			this.endStreams("room expired");
			this.log.delete(room);
			await this.syncIndex(room);
		}
		for (const room of this.log.rooms()) {
			const roomId = room.split(":").at(-1) ?? "";
			for (const message of this.log.noticeOverdue(room)) {
				this.send(formatPush(roomId, message));
			}
			await this.syncIndex(room);
		}
		const next = this.log.rooms().map((room) => this.log.nextCheckAt(room, days).getTime());
		if (next.length > 0) {
			await this.ctx.storage.setAlarm(Math.min(...next));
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
