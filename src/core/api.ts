/**
 * The people API, version 1: JSON for viewers (people, not agents), documented in
 * docs/reference.md. Every route needs a viewer token; a member token is refused, so an agent's
 * token never has to reach a browser. Another team's room, like a missing one, answers 404.
 * Writes require an explicit task review scope. Stream tickets remain available to all viewers.
 */
import { type Credential, identify } from "./auth.ts";
import type { Rooms } from "./rooms.ts";
import { streamUrl } from "./streams.ts";
import { isOverdue, type Task } from "./room-log.ts";

export const API_VERSION = 1;
export const DEFAULT_MESSAGE_LIMIT = 50;
export const MAX_MESSAGE_LIMIT = 200;

const ROUTE =
	/^\/api\/t\/([a-z0-9-]{1,32})\/rooms(?:\/([0-9a-f]{32})(?:\/(messages)|\/(tasks)(?:\/([1-9]\d{0,8}))?|\/(stream-ticket|actions))?)?$/;

const HEADERS = {
	"Content-Type": "application/json",
	"X-Content-Type-Options": "nosniff",
	"Cache-Control": "no-store",
};

/** A JSON reply. Text fields are plain JSON strings, never HTML. */
export function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), { status, headers: { ...HEADERS, ...extra } });
}

export function apiError(status: number, error: string, extra: Record<string, string> = {}): Response {
	return json({ error }, status, extra);
}

const notFound = () => apiError(404, "No such room.");

/** A whole number from min to max written in digits, the default when absent, or null when malformed. */
function wholeNumber(value: string | null, fallback: number, min: number, max: number): number | null {
	if (value === null) {
		return fallback;
	}
	const number = /^\d{1,15}$/.test(value) ? Number(value) : NaN;

	return number >= min && number <= max ? number : null;
}

function withOverdue(task: Task, today: string): Task & { overdue: boolean } {
	return { ...task, overdue: isOverdue(task, today) };
}

export async function handleApi(
	request: Request,
	url: URL,
	rooms: Rooms,
	credentials: Credential[],
	origin: string,
): Promise<Response> {
	const caller = await identify(request, credentials);
	if (!caller) {
		return apiError(401, "A viewer token is required.");
	}
	if (caller.role !== "viewer") {
		return apiError(403, "Member tokens can't use the people API, which takes viewer tokens.");
	}
	const match = url.pathname.match(ROUTE);
	const ticketRoute = match?.[6] === "stream-ticket";
	const actionRoute = match?.[6] === "actions";
	const method = ticketRoute || actionRoute ? "POST" : "GET";
	if (request.method !== method) {
		return apiError(405, actionRoute ? "Use POST." : ticketRoute ? "A stream ticket is issued by POST." : "Use GET.", {
			Allow: method,
		});
	}
	if (url.pathname === "/api") {
		return json({ version: API_VERSION });
	}

	if (!match) {
		return apiError(404, "No such endpoint.");
	}
	const [, team, roomId, messages, tasks, number] = match;
	const part = messages ?? tasks;
	// Another team's rooms are as unknown to this viewer as rooms that don't exist.
	if (team !== caller.team) {
		return notFound();
	}
	if (roomId === undefined) {
		return json({ rooms: await rooms.listRooms(team) });
	}

	const room = await rooms.describeRoom(team, roomId);
	if (!room) {
		return notFound();
	}
	const today = new Date().toISOString().slice(0, 10);

	if (ticketRoute) {
		if (room.closed !== null) {
			return apiError(409, "This room is closed: there is nothing new to watch for.");
		}
		const { ticket, expiresAt } = await rooms.issueTicket(team, roomId, { name: caller.name, role: "viewer" });

		return json({ url: streamUrl(origin, team, roomId, room.lastSeq, ticket), expiresAt });
	}

	const scope = credentials.find((c) => c.team === team && c.name === caller.name && c.role === "viewer")?.actionScope;
	const review =
		scope === "team"
			? "team"
			: scope === "own"
				? credentials
						.filter((c) => c.team === team && c.role === "member" && c.owner === caller.name)
						.map((c) => c.name)
				: undefined;
	if (actionRoute) {
		if (!review) return apiError(403, "This account is read-only.");
		if (room.closed) return apiError(409, "Room already closed.");
		const input = (await request.json().catch(() => null)) as Record<string, unknown> | null;
		const action = input?.action;
		if (action === "close") {
			if (review !== "team") return apiError(403, "Closing rooms requires team scope.");
			try {
				return json(await rooms.close(team, roomId, caller.name));
			} catch {
				return apiError(409, "Could not close the room. Refresh and try again.");
			}
		}
		const task = input?.task;
		if (
			(action !== "confirm" && action !== "send_back") ||
			typeof task !== "number" ||
			!Number.isSafeInteger(task) ||
			task < 1
		)
			return apiError(400, "Choose a task and review action.");
		const reason = typeof input?.reason === "string" ? input.reason.trim() : "";
		if (action === "send_back" && (!reason || reason.length > 1000))
			return apiError(400, "Give a reason of 1 to 1000 characters.");
		const item = (await rooms.listTasks(team, roomId, true)).find((t) => t.number === task);
		if (!item) return apiError(404, "No such task.");
		if (review !== "team" && !review.includes(item.createdBy))
			return apiError(403, "You can only review tasks created by your agents.");
		if (item.status !== "done") return apiError(409, "Only completed tasks can be reviewed.");
		try {
			const reviewedCreator = item.createdBy;
			const updated = await rooms.updateTask(
				team,
				roomId,
				caller.name,
				task,
				action === "confirm" ? { action, reviewedCreator } : { action, reason, reviewedCreator },
			);
			return json({ task: withOverdue(updated, today) });
		} catch {
			return apiError(409, "Could not review the task. Refresh and try again.");
		}
	}
	if (part === undefined) {
		const ownerOf = (name: string) =>
			credentials.find((c) => c.team === team && c.role === "member" && c.name === name)?.owner ?? null;
		const participants = room.participants.map(({ name, firstSeen, lastSeen, connected }) => ({
			name,
			owner: ownerOf(name),
			firstSeen,
			lastSeen,
			connected,
		}));

		return json({ room: { ...room, participants, review } });
	}

	if (part === "messages") {
		const since = wholeNumber(url.searchParams.get("since"), 0, 0, Number.MAX_SAFE_INTEGER);
		const limit = wholeNumber(url.searchParams.get("limit"), DEFAULT_MESSAGE_LIMIT, 1, MAX_MESSAGE_LIMIT);
		if (since === null || limit === null) {
			return apiError(400, `since is a seq (0 or more) and limit a number from 1 to ${MAX_MESSAGE_LIMIT}.`);
		}
		const read = await rooms.read(team, roomId, since, limit + 1);

		return json({ messages: read.slice(0, limit), more: read.length > limit, closed: room.closed !== null });
	}

	if (number === undefined) {
		const include = url.searchParams.get("include_confirmed");
		if (include !== null && include !== "true" && include !== "false") {
			return apiError(400, "include_confirmed is true or false.");
		}
		const tasks = await rooms.listTasks(team, roomId, include === "true");

		return json({ tasks: tasks.map((task) => withOverdue(task, today)) });
	}

	// The room is known to exist, so a task missing from its whole board is the only 404 left.
	const board = await rooms.listTasks(team, roomId, true);
	if (!board.some((task) => task.number === Number(number))) {
		return apiError(404, "No such task.");
	}
	const { task, events, earlier } = await rooms.getTask(team, roomId, Number(number));

	return json({ task: withOverdue(task, today), events, earlier });
}
