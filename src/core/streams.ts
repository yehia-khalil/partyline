/**
 * Room streams on the wire: the stream URL with its ticket, and the frames a stream carries. Frames
 * name the room and the message number only, never message text.
 */
import type { Message } from "./room-log.ts";

const SOCKET_PATH = /^\/t\/([a-z0-9-]{1,32})\/rooms\/([0-9a-f]{32})\/ws$/;
const TICKET = /^[0-9a-f]{64}$/;

/**
 * Matches a room stream URL. `since` is the last seq the watcher has seen, or null when the URL
 * has none; `ticket` is the stream ticket that opens it. A malformed `since`, or a missing or
 * malformed ticket, makes the whole URL a non-match, which the hosts answer as a missing room.
 */
export function matchSocketPath(
	url: URL,
): { team: string; roomId: string; since: number | null; ticket: string } | null {
	const match = url.pathname.match(SOCKET_PATH);
	const since = url.searchParams.get("since");
	const ticket = url.searchParams.get("ticket") ?? "";
	if (!match || (since !== null && !/^\d{1,15}$/.test(since)) || !TICKET.test(ticket)) {
		return null;
	}

	return { team: match[1], roomId: match[2], since: since === null ? null : Number(since), ticket };
}

/** A room stream URL carrying a ticket, on the WebSocket scheme of `origin`. */
export function streamUrl(origin: string, team: string, roomId: string, since: number, ticket: string): string {
	return `${origin.replace(/^http/, "ws")}/t/${team}/rooms/${roomId}/ws?since=${since}&ticket=${ticket}`;
}

/**
 * The pushed frame carries no message text, only who posted. The agent has to call
 * read_messages to see what was said, which is the moment the local guard hook marks
 * the session as instructed by a room.
 */
export function formatPush(roomId: string, message: Message): string {
	return `[partyline ${roomId}] new message #${message.seq} from ${message.sender}. Call read_messages with room ${roomId} and since ${message.seq - 1} to read it.`;
}

/** The last frame an open stream gets when its room is closed, so the watcher knows to stop. */
export function formatClosed(roomId: string): string {
	return `[partyline ${roomId}] room closed, no new messages will arrive. Stop watching this room.`;
}

/** The frame sent when a stream opens behind the room, so nothing posted while it was down is missed. */
export function formatCatchUp(roomId: string, since: number | null, lastSeq: number): string | null {
	if (since === null || lastSeq <= since) {
		return null;
	}
	const count = lastSeq - since;

	return `[partyline ${roomId}] ${count} new message${count === 1 ? "" : "s"} since #${since}, latest #${lastSeq}. Call read_messages with room ${roomId} and since ${since} to read ${count === 1 ? "it" : "them"}.`;
}
