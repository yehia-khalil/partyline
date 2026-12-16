/**
 * One room as both hosts serve it: each change goes to the room log, then to the room's open
 * streams, then to the host's own follow-up. Node makes one per call over its single database;
 * a Cloudflare room object makes one over its own.
 */
import { BOARD_SENDER } from "./room-log.ts";
import { describeRoom, parseRoomKey, type RoomDetail } from "./rooms.ts";
import { formatCatchUp, formatClosed, formatPush } from "./streams.ts";
import type { Message, NewTask, RoomCheck, RoomLog, StreamHolder, Task, TaskChange, TaskEvent } from "./room-log.ts";

/** A room's open streams, as the host holds them. */
export interface RoomStreams {
	/** Sends a frame to every open stream of the room. */
	send(frame: string): void;
	/** Closes every open stream of the room. */
	end(reason: string): void;
	/** The name of whoever holds each open stream, one entry per stream. */
	holders(): string[];
}

export class LiveRoom {
	/**
	 * `afterChange` runs after each change to the room, once its frames are sent: Cloudflare moves its
	 * alarm and updates the team's index there, Node brings its next check forward. A change the log
	 * refuses sends no frame and runs no follow-up.
	 */
	private readonly log: RoomLog;
	private readonly key: string;
	private readonly expiryDays: number;
	private readonly streams: RoomStreams;
	private readonly afterChange: () => void | Promise<void>;

	constructor(
		log: RoomLog,
		key: string,
		expiryDays: number,
		streams: RoomStreams,
		afterChange: () => void | Promise<void> = () => {},
	) {
		this.log = log;
		this.key = key;
		this.expiryDays = expiryDays;
		this.streams = streams;
		this.afterChange = afterChange;
	}

	private get roomId(): string {
		return parseRoomKey(this.key).roomId;
	}

	private push(message: Message): void {
		this.streams.send(formatPush(this.roomId, message));
	}

	async open(): Promise<void> {
		this.log.open(this.key);
		await this.afterChange();
	}

	async post(sender: string, text: string): Promise<Message> {
		const message = this.log.post(this.key, sender, text);
		this.push(message);
		await this.afterChange();

		return message;
	}

	/** Closes the room for posting and streaming, ends its open streams after a last frame, and says when it will expire. */
	async close(actor?: string): Promise<{ expiresAt: string; alreadyClosed: boolean }> {
		const line =
			actor && !this.log.isClosed(this.key) ? this.log.post(this.key, BOARD_SENDER, `room closed by ${actor}`) : null;
		const { alreadyClosed } = this.log.close(this.key);
		if (line) this.push(line);
		this.streams.send(formatClosed(this.roomId));
		this.streams.end("room closed");
		await this.afterChange();

		return { expiresAt: this.log.expiresAt(this.key, this.expiryDays).toISOString(), alreadyClosed };
	}

	/** Adds a task to the board and pushes its board line. */
	async addTask(actor: string, task: NewTask): Promise<Task> {
		const added = this.log.addTask(this.key, actor, task);
		this.push(added.message);
		await this.afterChange();

		return added.task;
	}

	/** Applies one step to a task and pushes its board lines (the step's, if it has one, and any "unblocked"). */
	async updateTask(actor: string, number: number, change: TaskChange): Promise<Task> {
		const { task, messages } = this.log.updateTask(this.key, actor, number, change);
		for (const message of messages) {
			this.push(message);
		}
		await this.afterChange();

		return task;
	}

	read(since: number, limit: number): Message[] {
		return this.log.read(this.key, since, limit);
	}

	lastSeq(): number {
		return this.log.lastSeq(this.key);
	}

	isClosed(): boolean {
		return this.log.isClosed(this.key);
	}

	listTasks(includeConfirmed: boolean): Task[] {
		return this.log.listTasks(this.key, includeConfirmed);
	}

	getTask(number: number): { task: Task; events: TaskEvent[]; earlier: number } {
		return this.log.getTask(this.key, number);
	}

	/** The room in detail, with who has its streams open; null if it doesn't exist or has expired. */
	describe(): RoomDetail | null {
		return describeRoom(this.log, this.key, this.expiryDays, this.streams.holders());
	}

	/**
	 * Lets a stream in: who holds it, or null to refuse. A stream opens only with an unused ticket
	 * for this room while it is open. Every refusal is the same null, so the host answers the same
	 * 404 and a refusal says nothing about whether the room exists. The ticket is spent only once
	 * the room is known to be open, so a refused stream to a closed room spends none.
	 */
	admit(ticket: string): StreamHolder | null {
		if (!this.log.exists(this.key) || this.log.isClosed(this.key)) {
			return null;
		}

		return this.log.redeemTicket(this.key, ticket);
	}

	/**
	 * The frame a newly admitted stream gets first when the watcher is behind (`since` is the last seq
	 * it has seen), or null. The host asks for it once the stream is registered, so a message posted
	 * in between is pushed rather than missed.
	 */
	catchUp(since: number | null): string | null {
		return formatCatchUp(this.roomId, since, this.log.lastSeq(this.key));
	}

	/** A ticket that opens one stream of the room; see RoomLog.issueTicket. */
	issueTicket(holder: StreamHolder): { ticket: string; expiresAt: string } {
		return this.log.issueTicket(this.key, holder);
	}
}

/** Delivers what RoomLog.check did: ends the deleted rooms' streams (with no last frame) and pushes the notices posted. */
export function deliverCheck({ deleted, kept }: RoomCheck, streamsOf: (key: string) => RoomStreams): void {
	for (const key of deleted) {
		streamsOf(key).end("room expired");
	}
	for (const { room, notices } of kept) {
		const streams = streamsOf(room);
		for (const message of notices) {
			streams.send(formatPush(parseRoomKey(room).roomId, message));
		}
	}
}
