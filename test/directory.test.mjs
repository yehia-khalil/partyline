import { test } from "node:test";
import assert from "node:assert/strict";
import { openDirectory } from "../src/core/directory.ts";
import { identify } from "../src/core/auth.ts";

const root = "h".repeat(64);
function memory() {
	let data = null;
	return {
		read: () => structuredClone(data),
		write: (state) => {
			data = structuredClone(state);
		},
	};
}
function request(token, body) {
	return new Request("https://example.org/api/team", {
		method: "POST",
		headers: { Authorization: "Bearer " + token },
		body: JSON.stringify(body),
	});
}
test("managed teams import once and preserve existing identities", async () => {
	const store = memory();
	const member = "a".repeat(64),
		viewer = "b".repeat(64);
	await assert.rejects(openDirectory(store, JSON.stringify({ one: { agent: member }, bad: { bob: member } }), root));
	assert.equal(store.read(), null);
	await openDirectory(
		store,
		JSON.stringify({
			one: { agent: member },
			two: { members: { bot: { token: "c".repeat(64), owner: "bob" } }, viewers: { bob: viewer } },
		}),
		root,
	);
	const directory = await openDirectory(store, "stale");
	const accounts = await directory.accounts();
	assert.equal(accounts[1].owner, "bob");
	assert.equal((await identify(request(member), accounts)).name, "agent");
	assert.equal((await identify(request(viewer), accounts)).role, "viewer");
	assert.ok(!JSON.stringify(store.read()).includes(member));
});
test("setup issues one admin viewer per team", async () => {
	const directory = await openDirectory(memory(), undefined, root);
	const setup = { action: "setup", team: "core", name: "alice" };
	assert.equal((await directory.fetch(request("invalid", setup))).status, 403);
	const { token } = await (await directory.fetch(request(root, setup))).json();
	assert.equal((await identify(request(token), await directory.accounts())).role, "viewer");
	assert.equal((await directory.fetch(request(root, { ...setup, name: "bob" }))).status, 409);
});
test("host can recover the same administrator after restart without creating another account", async () => {
	const store = memory();
	const initial = await openDirectory(store, undefined, root);
	const person = { team: "core", name: "alice" };
	const { token } = await (await initial.fetch(request(root, { ...person, action: "setup" }))).json();
	const directory = await openDirectory(store, undefined, root);
	const recover = { ...person, action: "recover" };
	assert.equal((await directory.fetch(request(token, recover))).status, 403);
	assert.equal((await directory.fetch(request(root, { ...recover, name: "other" }))).status, 404);
	const replacement = await (await directory.fetch(request(root, recover))).json();
	const accounts = await (await openDirectory(store)).accounts();
	assert.equal(accounts.length, 1);
	assert.equal(await identify(request(token), accounts), null);
	assert.deepEqual(await identify(request(replacement.token), accounts), { ...person, role: "viewer" });
});
