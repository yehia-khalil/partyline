/**
 * Rooms, the seam each host fills (Node over one database, Cloudflare over one object per room),
 * and the room list and room detail both hosts build from a room log.
 */
import {
	expiryFrom,
	type Message,
	type NewTask,
	type Participant,
	type RoomLog,
	type RoomSummary,
	type StreamHolder,
	type Task,
	type TaskChange,
	type TaskEvent,
	withOverdue,
} from "./room-log.ts";

export interface Rooms {
	open(team: string, roomId: string): Promise<void>;
	post(team: string, roomId: string, sender: string, text: string): Promise<Message>;
	read(team: string, roomId: string, since: number, limit: number): Promise<Message[]>;
	lastSeq(team: string, roomId: string): Promise<number>;
	/** Closes a room for posting and streaming, ends its open streams, and says when it will expire. */
	close(team: string, roomId: string, actor?: string): Promise<{ expiresAt: string; alreadyClosed: boolean }>;
	isClosed(team: string, roomId: string): Promise<boolean>;
	/** Adds a task to the room's board and pushes its board line to the room's streams. */
	addTask(team: string, roomId: string, actor: string, task: NewTask): Promise<Task>;
	/** Applies one step to a task and pushes its board lines (the step's, if it has one, and any "unblocked") to the room's streams. */
	updateTask(team: string, roomId: string, actor: string, number: number, change: TaskChange): Promise<Task>;
	listTasks(team: string, roomId: string, includeConfirmed: boolean): Promise<Task[]>;
	getTask(team: string, roomId: string, number: number): Promise<{ task: Task; events: TaskEvent[]; earlier: number }>;
	/** The team's rooms that have not expired, latest activity first. Holds no message or task text. */
	listRooms(team: string): Promise<RoomEntry[]>;
	/** The room's list entry, who has taken part in it, and who has its streams open; null if it doesn't exist or has expired. */
	describeRoom(team: string, roomId: string): Promise<RoomDetail | null>;
	/** A ticket that opens one stream of the room, for the member or viewer who asked; see RoomLog.issueTicket. */
	issueTicket(team: string, roomId: string, holder: StreamHolder): Promise<{ ticket: string; expiresAt: string }>;
}

/** One room in a team's room list. Task counts mean what the board shows: overdue and blocked as list_tasks marks them. */
export type RoomEntry = { id: string } & ReturnType<typeof withOverdue>;

/**
 * One room in detail. Each participant says whether they have a stream open; connectedCount counts
 * every open stream, viewers' included.
 */
export type RoomDetail = RoomEntry & { participants: (Participant & { connected: boolean })[]; connectedCount: number };

/**
 * Turns each room's summary into its list entry, as seen at `now`: drops rooms already past their
 * expiry (a host may not have deleted them yet) and sorts by latest activity, newest first.
 */
export function roomList(
	rooms: { id: string; summary: RoomSummary }[],
	expiryDays: number,
	now = new Date(),
): RoomEntry[] {
	const today = now.toISOString().slice(0, 10);

	return rooms
		.filter(({ summary }) => expiryFrom(summary.lastActivity, expiryDays) > now)
		.map(({ id, summary }) => ({ id, ...withOverdue(summary, today) }))
		.sort((a, b) =>
			a.lastActivity < b.lastActivity ? 1 : a.lastActivity > b.lastActivity ? -1 : a.id < b.id ? -1 : 1,
		);
}

/** A team's rooms in a log that holds every team's rooms, as on Node. */
export function listTeamRooms(log: RoomLog, team: string, expiryDays: number, now = new Date()): RoomEntry[] {
	const prefix = roomKey(team, "");
	const rooms = log
		.rooms()
		.filter((key) => key.startsWith(prefix))
		.map((key) => ({ id: key.slice(prefix.length), summary: log.summary(key) }));

	return roomList(rooms, expiryDays, now);
}

/**
 * A room of a log in detail, as `describeRoom` reports it, or null once it is gone or past its expiry.
 * `connected` names the holder of each open stream, once per stream.
 */
export function describeRoom(
	log: RoomLog,
	key: string,
	expiryDays: number,
	connected: string[],
	now = new Date(),
): RoomDetail | null {
	if (!log.exists(key)) {
		return null;
	}
	const [entry] = roomList([{ id: parseRoomKey(key).roomId, summary: log.summary(key) }], expiryDays, now);
	const participants = log
		.participants(key)
		.map(({ name, firstSeen, lastSeen }) => ({ name, firstSeen, lastSeen, connected: connected.includes(name) }));

	return entry ? { ...entry, participants, connectedCount: connected.length } : null;
}

/** The storage key of a team's room: one team can never reach another team's rooms. */
export function roomKey(team: string, roomId: string): string {
	return `${team}:${roomId}`;
}

/** The team and room ID of a room key, "<team>:<room id>". A room ID never holds a colon. */
export function parseRoomKey(key: string): { team: string; roomId: string } {
	const at = key.lastIndexOf(":");

	return { team: key.slice(0, at), roomId: key.slice(at + 1) };
}
