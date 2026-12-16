/**
 * Unit tests of LiveRoom, the room both hosts serve: what each change sends to the room's open
 * streams and when the host's follow-up runs, against a fake set of streams.
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { deliverCheck, LiveRoom } from "../src/core/live-room.ts";
import { RoomLog } from "../src/core/room-log.ts";

const ID = "a".repeat(32);
const ROOM = `core:${ID}`;

/** A room over an in-memory log, with streams that record what they get and a follow-up that records each run. */
function freshRoom(holders = []) {
	const db = new DatabaseSync(":memory:");
	const log = new RoomLog({ all: (query, ...params) => db.prepare(query).all(...params) });
	const events = [];
	const streams = {
		send: (frame) => events.push(`send ${frame}`),
		end: (reason) => events.push(`end ${reason}`),
		holders: () => holders,
	};
	const room = new LiveRoom(log, ROOM, 30, streams, async () => {
		events.push("after");
	});

	return { db, log, room, events, streams };
}

test("a post is written, pushed to the room's streams, then followed up", async () => {
	const { room, events } = freshRoom();
	await room.open();
	events.length = 0;

	const message = await room.post("alice-claude", "hello");
	assert.equal(message.seq, 1);
	assert.deepEqual(events, [
		`send [partyline ${ID}] new message #1 from alice-claude. Call read_messages with room ${ID} and since 0 to read it.`,
		"after",
	]);
});

test("opening a room runs the follow-up and sends nothing", async () => {
	const { room, events } = freshRoom();
	await room.open();
	assert.deepEqual(events, ["after"]);
});

test("a change the log refuses sends no frame and runs no follow-up", async () => {
	const { room, events } = freshRoom();
	await room.open();
	await room.close();
	events.length = 0;

	await assert.rejects(room.post("alice-claude", "too late"), /This room is closed/);
	await assert.rejects(room.updateTask("alice-claude", 9, { action: "claim" }));
	assert.deepEqual(events, []);
});

test("a task step pushes each of its board lines, the unblocked one included", async () => {
	const { room, events } = freshRoom();
	await room.open();
	await room.addTask("alice-claude", { title: "first" });
	await room.addTask("alice-claude", { title: "second", waitsFor: [1] });
	await room.updateTask("bob-claude", 1, { action: "claim" });
	await room.updateTask("bob-claude", 1, { action: "done" });
	events.length = 0;

	await room.updateTask("alice-claude", 1, { action: "confirm", members: ["alice-claude", "bob-claude"] });
	const lines = room.read(0, 50).slice(-2);
	assert.match(lines[1].text, /unblocked/);
	assert.deepEqual(events, [
		...lines.map(
			(m) =>
				`send [partyline ${ID}] new message #${m.seq} from [board]. Call read_messages with room ${ID} and since ${m.seq - 1} to read it.`,
		),
		"after",
	]);
});

test("closing sends the closed frame, then ends the streams, even when the room was already closed", async () => {
	const { room, events } = freshRoom();
	await room.open();
	events.length = 0;

	const first = await room.close();
	const again = await room.close();
	assert.deepEqual([first.alreadyClosed, again.alreadyClosed], [false, true]);
	assert.ok(Date.parse(first.expiresAt) > Date.now());
	const closing = [
		`send [partyline ${ID}] room closed, no new messages will arrive. Stop watching this room.`,
		"end room closed",
		"after",
	];
	assert.deepEqual(events, [...closing, ...closing]);
});

test("reads send nothing and run no follow-up", async () => {
	const { room, events } = freshRoom();
	await room.open();
	await room.post("alice-claude", "hello");
	events.length = 0;

	room.read(0, 50);
	room.lastSeq();
	room.isClosed();
	room.listTasks(true);
	room.describe();
	room.issueTicket({ name: "alice", role: "viewer" });
	assert.deepEqual(events, []);
});

test("the room in detail says who holds its streams", async () => {
	const { room } = freshRoom(["alice-claude", "alice"]);
	await room.open();
	await room.post("alice-claude", "hi");
	await room.post("bob-claude", "hey");

	const detail = room.describe();
	assert.equal(detail.connectedCount, 2);
	assert.deepEqual(
		detail.participants.map((p) => [p.name, p.connected]),
		[
			["alice-claude", true],
			["bob-claude", false],
		],
	);
});

test("a room that doesn't exist has no detail", () => {
	const { room } = freshRoom();
	assert.equal(room.describe(), null);
});

test("delivering a check ends the deleted rooms' streams with no frame and pushes the notices", () => {
	const other = `core:${"b".repeat(32)}`;
	const events = [];
	const streamsOf = (key) => ({
		send: (frame) => events.push(`${key} send ${frame}`),
		end: (reason) => events.push(`${key} end ${reason}`),
		holders: () => [],
	});
	const notice = { seq: 4, sender: "[board]", text: "task #1 is overdue (due 2026-12-01)", at: "" };

	deliverCheck(
		{
			deleted: [other],
			kept: [
				{ room: ROOM, notices: [notice] },
				{ room: `core:${"c".repeat(32)}`, notices: [] },
			],
			nextAt: null,
		},
		streamsOf,
	);
	assert.deepEqual(events, [
		`${other} end room expired`,
		`${ROOM} send [partyline ${ID}] new message #4 from [board]. Call read_messages with room ${ID} and since 3 to read it.`,
	]);
});

test("a stream gets in once with an unused ticket for the open room, and every refusal is the same null", async () => {
	const { log, room } = freshRoom();
	const holder = { name: "alice-claude", role: "member" };
	assert.equal(room.admit("f".repeat(64)), null, "a room that doesn't exist");

	await room.open();
	const { ticket } = room.issueTicket(holder);
	assert.equal(room.admit("f".repeat(64)), null, "a ticket never issued");
	const other = new LiveRoom(log, `core:${"b".repeat(32)}`, 30, { send() {}, end() {}, holders: () => [] });
	await other.open();
	assert.equal(other.admit(ticket), null, "another room's ticket");
	assert.deepEqual(room.admit(ticket), holder);
	assert.equal(room.admit(ticket), null, "a used ticket");
});

test("a closed room lets no stream in and spends no ticket", async () => {
	const { db, room } = freshRoom();
	await room.open();
	room.issueTicket({ name: "alice", role: "viewer" });
	const [{ ticket }] = db.prepare("SELECT ticket FROM room_stream_tickets").all();
	db.prepare("UPDATE rooms SET closed_at = ?").run(new Date().toISOString());

	assert.equal(room.admit(ticket), null);
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM room_stream_tickets").get().n, 1);
});

test("a stream that is behind gets a catch-up frame first; one that is up to date or has no since gets none", async () => {
	const { room } = freshRoom();
	await room.open();
	await room.post("alice-claude", "one");
	await room.post("alice-claude", "two");

	assert.equal(
		room.catchUp(0),
		`[partyline ${ID}] 2 new messages since #0, latest #2. Call read_messages with room ${ID} and since 0 to read them.`,
	);
	assert.equal(room.catchUp(2), null);
	assert.equal(room.catchUp(null), null);
});

test("a full message quota still permits exactly one named closure", async () => {
	const { room } = freshRoom();
	await room.open();
	for (let i = 0; i < 30; i++) await room.post("bob-agent", "progress");
	await assert.rejects(room.post("bob-agent", "more"));
	assert.equal((await room.close("alice")).alreadyClosed, false);
	assert.equal((await room.close("bob")).alreadyClosed, true);
	assert.deepEqual(
		room.read(30, 10).map((m) => [m.sender, m.text]),
		[["[board]", "room closed by alice"]],
	);
});
