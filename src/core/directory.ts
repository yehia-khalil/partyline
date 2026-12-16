import { MEMBER_NAME, parseTeams, type Credential, digest } from "./auth.ts";
import { apiError, json } from "./api.ts";

type Scope = false | "own" | "team";
type Invite = { id: string; team: string; scope: Scope; hash: string; expires: number };
export type DirectoryState = { accounts: Credential[]; invites?: Invite[]; retired?: { team: string; name: string }[] };
export type Storage = { read(): DirectoryState | null; write(state: DirectoryState): void };
export interface Directory {
	accounts(): Promise<Credential[]>;
	fetch(request: Request): Promise<Response>;
}

// One writer (the Node process or one Durable Object). Finish all async work
// before reading the snapshot. Each change commits with a single SQLite write.
export async function openDirectory(store: Storage, teams?: string, admin?: string): Promise<Directory> {
	if (admin && !/^[!-~]{32,256}$/.test(admin))
		throw Error("ADMIN_TOKEN must be 32–256 printable non-space characters.");
	const root = admin ? await digest(admin) : null;
	if (!store.read()) {
		const accounts = teams || !root ? parseTeams(teams) : [];
		if (root) {
			for (const account of accounts) {
				account.token = await digest(account.token);
				account.hashed = true;
				if (account.token === root) throw Error("ADMIN_TOKEN must be unique.");
			}
			store.write({ accounts });
		} else
			return {
				async accounts() {
					return accounts;
				},
				async fetch() {
					return apiError(404, "Managed teams are not enabled.");
				},
			};
	}
	return {
		async accounts() {
			return store.read()!.accounts;
		},
		async fetch(request) {
			if (request.method !== "POST") return apiError(405, "Use POST.", { Allow: "POST" });
			const bearer = /^Bearer\s+(\S.*)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
			if (!bearer) return apiError(401, "Sign in first.");
			const key = await digest(bearer);
			const input = await request.json().catch(() => null);
			if (!input || typeof input !== "object" || Array.isArray(input)) return apiError(400, "Invalid request.");
			const { team, name, action, scope, owner, id } = input as Record<string, unknown>;
			const token = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
			const hash = await digest(token);
			const state = store.read()!;
			const { accounts } = state;
			const validName = typeof name === "string" && MEMBER_NAME.test(name);
			if (action === "setup" || action === "recover") {
				if (key !== root || accounts.some((c) => c.token === key))
					return apiError(403, "Use the host admin credential.");
				if (typeof team !== "string" || !/^[a-z0-9-]{1,32}$/.test(team) || !validName)
					return apiError(400, "Invalid team or admin name.");
				if (action === "recover") {
					const current = accounts.find((c) => c.team === team && c.name === name && c.admin && c.role === "viewer");
					if (!current) return apiError(404, "No matching administrator for this team.");
					current.token = hash;
					store.write(state);
					return json({ token, team });
				}
				if (accounts.some((c) => c.team === team && (c.admin || c.name === name)))
					return apiError(409, "Team already administered or name in use.");
				accounts.push({ team, name, role: "viewer", owner: null, admin: true, token: hash, hashed: true });
				store.write(state);
				return json({ token, team });
			}
			const invites = (state.invites = (state.invites ?? []).filter((i) => i.expires > Date.now()));
			const validScope = scope === false || scope === "own" || scope === "team";
			function available(group: string) {
				return (
					validName &&
					!accounts.some((c) => c.team === group && (c.name === name || c.owner === name)) &&
					!state.retired?.some((c) => c.team === group && c.name === name)
				);
			}
			if (action === "accept") {
				const invitation = invites.find((i) => i.hash === key);
				if (!invitation) return apiError(403, "Invitation expired, revoked or already accepted.");
				if (!validName || !available(invitation.team)) return apiError(409, "Choose a different account name.");
				accounts.push({
					team: invitation.team,
					name,
					role: "viewer",
					token: hash,
					hashed: true,
					owner: null,
					actionScope: invitation.scope,
				});
				state.invites = invites.filter((i) => i !== invitation);
				store.write(state);
				return json({ team: invitation.team, token });
			}
			const actor = accounts.find((c) => c.token === key && c.role === "viewer" && c.team === team);
			if (!actor) return apiError(403, "A viewer on this team is required.");
			const group = accounts.filter((c) => c.team === actor.team);
			const denied = () => apiError(403, "You do not have permission for this change.");
			const target = group.find((c) => c.name === name);
			const save = (body: unknown = {}) => {
				store.write(state);
				return json(body);
			};
			switch (action) {
				case "list":
					return json({
						name: actor.name,
						admin: !!actor.admin,
						scope: actor.actionScope ?? false,
						people: group
							.filter((c) => actor.admin || c.owner === actor.name)
							.map((c) => ({
								name: c.name,
								owner: c.owner,
								role: c.role,
								scope: c.actionScope ?? false,
								admin: !!c.admin,
								needsToken: !!c.needsToken,
							})),
						invites: actor.admin
							? invites.filter((i) => i.team === team).map(({ id, scope, expires }) => ({ id, scope, expires }))
							: [],
					});
				case "invite": {
					if (!actor.admin) return denied();
					if (!validScope) return apiError(400, "Invalid scope.");
					invites.push({ id: crypto.randomUUID(), team: actor.team, scope, hash, expires: Date.now() + 86400000 });
					return save({ token });
				}
				case "cancel":
					if (!actor.admin) return denied();
					state.invites = invites.filter((i) => i.team !== team || i.id !== id);
					return save();
				case "register":
					if (!validName || !available(actor.team)) return apiError(409, "Choose a different agent name.");
					accounts.push({ team: actor.team, name, role: "member", owner: actor.name, token: hash, hashed: true });
					return save({ token });
				case "rotate":
					if (target?.role !== "member" || (!actor.admin && target.owner !== actor.name)) return denied();
					target.token = hash;
					delete target.needsToken;
					return save({ token });
				case "scope":
					if (!actor.admin || target?.role !== "viewer" || !validScope) return denied();
					target.actionScope = scope;
					return save();
				case "assign":
					if (
						!actor.admin ||
						target?.role !== "member" ||
						typeof owner !== "string" ||
						!group.some((c) => c.name === owner && c.role === "viewer")
					)
						return denied();
					if (target.owner !== owner) {
						// Discard the old credential. Only a subsequent explicit rotation
						// discloses a new configuration to the person requesting it.
						target.token = hash;
						target.needsToken = true;
						target.owner = owner;
					}
					return save();
				case "remove":
					if (!target || target.admin || (!actor.admin && !(target.role === "member" && target.owner === actor.name)))
						return denied();
					if (group.some((c) => c.owner === target.name))
						return apiError(409, "Reassign or remove this person's agents first.");
					state.accounts = accounts.filter((c) => c !== target);
					(state.retired ??= []).push({ team: actor.team, name: target.name });
					return save();
				default:
					return apiError(400, "Unknown action.");
			}
		},
	};
}
