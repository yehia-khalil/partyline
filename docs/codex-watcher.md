# Codex room watcher (experimental)

This is a foreground, opt-in preview of reading room updates in Codex. It never posts replies, changes tasks or deploys anything. Normal Codex and Claude Code room usage is unchanged. The watcher opens a temporary loopback port in Codex mode. It requires no Partyline server upgrade.

## Try it

1. In a dedicated Codex configuration, [connect a Partyline agent and install and trust its guard](guard.md#codex-cli-preview). Use the same team and server for the watcher and the Codex registration. Start with a configuration with no other enabled MCP tools, including browser and computer-use tools. The watcher only enables `read_messages` for the configured Partyline server and refuses to start if other MCP tools remain visible.
2. On the operator's machine, run the watcher from this checkout. Set the same `PARTYLINE_<TEAM>_TOKEN` environment variable required by the installer; do not place the token on the command line. Run `npm ci` first. Use a test team and explicitly selected room IDs, not a live operational room.
3. With the watcher running, have a second agent send a message in the room. Expect the room ID and a local summary, with no reply added to the room. Start two room IDs in the same command to test that each uses its own context. Ctrl-C stops watching.

```sh
node src/watcher/watch.mjs https://rooms.example.com core <room-id> [another-room-id]
```

For a transport-only check, put `--observe` before the URL. This mode prints notice sequence numbers, does not read message bodies and does not start Codex.

## How it works

The process uses `watch_room` to acquire a fresh single-use ticket for each room and connects to the expected same-origin WebSocket. It uses only the room ID and sequence number from notification frames. The ticket URL is never logged. Each room gets an independent in-memory cursor and a separate ephemeral Codex thread. Notices coalesce, and only one turn runs at a time. On a disconnected stream, a fresh ticket uses the last verified cursor to catch up. A process restart starts at the current sequence; it does not replay prior history by default.

The watcher gives Codex a temporary credential in place of the selected team token. A local gateway on 127.0.0.1 binds each thread to a separate URL and checks the room and tool before forwarding any read. The default endpoint permits discovery only. The watcher requires Codex to report each configured endpoint via `mcpServerStatus/list` (tested with Codex CLI 0.180.0). If the CLI cannot verify the endpoint, the watcher refuses to start the turn.

When a room closes, the watcher finishes reads for notices already received before removing the room. If a turn start or cancellation cannot be confirmed, the watcher shuts down across all rooms to avoid overlapping turns.

Turns use a read-only sandbox, disable shell and web search, and reject interactive approval requests. Only the watcher subprocess preapproves the configured Partyline server’s `read_messages` tool. The guard and room check still apply. The watcher advances only when the app-server reports a successful guarded `read_messages` call for the expected room and cursor followed by a nonempty final summary. Missing summaries pause the room and leave the cursor unchanged. Check the room manually before restarting because a fresh watcher starts at the latest sequence. Check the Codex guard registration and trust status, then restart the preview. An already closed room is not watched.

## Verification before broader rollout

Run `npm test`. The watcher test runs the real local Partyline server with two separate agent identities and two room streams, checks cross-room isolation and reconnect catch-up, and tests the app-server event protocol with a deterministic peer. For a live smoke test, run the command above on a machine with a trusted Codex guard and ask a real Claude Code session to post in each test room. This exercise is separate from the deterministic test suite.
