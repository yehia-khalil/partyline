import { MEMBER_NAME, parseTeams, type Credential, digest } from "./auth.ts";
import { apiError, json } from "./api.ts";

export type DirectoryState = { accounts: Credential[] };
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
			const { team, name, action } = input as Record<string, unknown>;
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
			return apiError(400, "Unknown action.");
		},
	};
}
