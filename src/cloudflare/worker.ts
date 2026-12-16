import { handleRequest, parseExpiryDays } from "../core/app.ts";
export { TeamDirectory } from "./directory.ts";
import { type Rooms, roomKey } from "../core/rooms.ts";
import { matchSocketPath } from "../core/streams.ts";
import type { WebAssets } from "../core/web.ts";
import type { Room } from "./room.ts";
// Built by Vite from src/web (npm run build), then bundled as text by the rules in wrangler.jsonc.
import html from "../../dist/web/index.html";
import css from "../../dist/web/app.css";
import script from "../../dist/web/app.js";

const assets: WebAssets = { html, css, script };

export { Room } from "./room.ts";
export { TeamIndex } from "./team-index.ts";

function room(env: Env, team: string, roomId: string): DurableObjectStub<Room> {
	return env.ROOM.get(env.ROOM.idFromName(roomKey(team, roomId)));
}

function teamIndex(env: Env, team: string) {
	return env.TEAM_INDEX.get(env.TEAM_INDEX.idFromName(team));
}

/**
 * Whether a room is in its team's index. Checked before reaching a Room for anything a viewer or a
 * stream can name, so probing room IDs that don't exist creates no Durable Object.
 */
function isIndexed(env: Env, team: string, roomId: string): Promise<boolean> {
	return teamIndex(env, team).has(roomId);
}

function roomsOn(env: Env): Rooms {
	return {
		open: (team, roomId) => room(env, team, roomId).open(),
		post: (team, roomId, sender, text) => room(env, team, roomId).post(sender, text),
		read: (team, roomId, since, limit) => room(env, team, roomId).read(since, limit),
		lastSeq: (team, roomId) => room(env, team, roomId).lastSeq(),
		close: (team, roomId, actor) => room(env, team, roomId).closeRoom(actor),
		isClosed: (team, roomId) => room(env, team, roomId).isClosed(),
		addTask: (team, roomId, actor, task) => room(env, team, roomId).addTask(actor, task),
		updateTask: (team, roomId, actor, number, change) => room(env, team, roomId).updateTask(actor, number, change),
		listTasks: (team, roomId, includeConfirmed) => room(env, team, roomId).listTasks(includeConfirmed),
		getTask: (team, roomId, number) => room(env, team, roomId).getTask(number),
		describeRoom: async (team, roomId) =>
			(await isIndexed(env, team, roomId)) ? room(env, team, roomId).describe() : null,
		listRooms: (team) => teamIndex(env, team).list(),
		issueTicket: (team, roomId, holder) => room(env, team, roomId).issueTicket(holder),
	};
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		// A bad ROOM_EXPIRY_DAYS fails closed, like a bad TEAMS: every call is refused and logged.
		try {
			parseExpiryDays(env.ROOM_EXPIRY_DAYS);
		} catch (error) {
			console.error(`partyline: ${(error as Error).message}`);
			return new Response("Server misconfigured", { status: 500 });
		}

		// A stream needs a ticket, which only a member's or viewer's own token can get. Any refusal,
		// an unknown room included, is the same 404. A team missing from TEAMS is refused before its
		// index is asked, and a room missing from the index is never reached, so a made-up URL
		// creates no Durable Object.
		const directory = env.DIRECTORY.getByName("teams");
		const socket = matchSocketPath(url);
		if (socket) {
			if (
				!(await directory.accounts()).some((c) => c.team === socket.team) ||
				!(await isIndexed(env, socket.team, socket.roomId))
			) {
				return new Response("Not found", { status: 404 });
			}

			return room(env, socket.team, socket.roomId).fetch(request);
		}

		return (
			(await handleRequest(request, roomsOn(env), directory, url.origin, assets)) ??
			new Response("Not found", { status: 404 })
		);
	},
} satisfies ExportedHandler<Env>;
