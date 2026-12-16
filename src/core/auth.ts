/**
 * Teams, members and viewers: reading the TEAMS setting and saying who a request comes from.
 */

const TEAM_NAME = /^[a-z0-9-]{1,32}$/;
/** A member or viewer name, as TEAMS and the tools that name members accept it. */
export const MEMBER_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const MIN_TOKEN_LENGTH = 32;

/** Who a request comes from: a member of a team, named by the token they hold. */
export type Member = { team: string; name: string };
/** A member is an agent that uses /mcp; a viewer is a person who only reads, through the people API. */
export type Role = "member" | "viewer";
export type Identity = Member & { role: Role };
/** owner: the person whose agent a member is, when TEAMS names one; always null for a viewer. */
export type Credential = Identity & {
	admin?: boolean;
	needsToken?: boolean;
	actionScope?: false | "own" | "team";
	hashed?: boolean;
	token: string;
	owner: string | null;
};

/**
 * Reads the TEAMS setting: team name to its members and viewers, each a name mapped to a token,
 * e.g. {"core": {"members": {"alice-claude": "<token>"}, "viewers": {"alice": "<token>"}}}.
 * A team written as a plain name-to-token object, {"core": {"alice-claude": "<token>"}}, has
 * members only. In the grouped shape a member may also be written as {"token": "<token>", "owner": "alice"},
 * naming the person whose agent it is. Throws on anything malformed, including a token used twice
 * or a viewer named like a member of the same team, so a bad setting fails closed and says why.
 */
export function parseTeams(teamsJson: string | undefined): Credential[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(teamsJson ?? "");
	} catch {
		throw new Error("TEAMS is not valid JSON.");
	}
	if (!isObject(parsed)) {
		throw new Error('TEAMS must be a JSON object, e.g. {"core": {"members": {"alice-claude": "<token>"}}}.');
	}

	const credentials: Credential[] = [];
	for (const [team, entry] of Object.entries(parsed)) {
		if (!TEAM_NAME.test(team)) {
			throw new Error(`TEAMS: team "${team}" must be a-z, 0-9 or dash, up to 32 characters.`);
		}
		if (!isObject(entry)) {
			throw new Error(
				`TEAMS: team "${team}" must map member names to tokens, e.g. {"members": {"alice-claude": "<token>"}}.`,
			);
		}
		// Tokens are strings, so an object under "members" or "viewers" can only mean the grouped shape.
		const grouped = isObject(entry.members) || isObject(entry.viewers);
		if (grouped) {
			const unknown = Object.keys(entry).find((key) => key !== "members" && key !== "viewers");
			if (unknown !== undefined) {
				throw new Error(`TEAMS: team "${team}" may only have "members" and "viewers", not "${unknown}".`);
			}
		}
		const groups: Array<[Role, unknown]> = grouped
			? [
					["member", entry.members ?? {}],
					["viewer", entry.viewers ?? {}],
				]
			: [["member", entry]];
		for (const [role, names] of groups) {
			if (!isObject(names)) {
				throw new Error(`TEAMS: the ${role}s of team "${team}" must map names to tokens.`);
			}
			for (const [name, value] of Object.entries(names)) {
				if (!MEMBER_NAME.test(name)) {
					throw new Error(
						`TEAMS: ${role} "${team}/${name}" must be a-z, 0-9, dot, dash or underscore, up to 40 characters.`,
					);
				}
				let token = value;
				let owner: string | null = null;
				if (grouped && role === "member" && isObject(value)) {
					const unknown = Object.keys(value).find((key) => key !== "token" && key !== "owner");
					if (unknown !== undefined) {
						throw new Error(`TEAMS: member "${team}/${name}" may only have "token" and "owner", not "${unknown}".`);
					}
					token = value.token;
					if (value.owner !== undefined) {
						if (typeof value.owner !== "string" || !MEMBER_NAME.test(value.owner)) {
							throw new Error(
								`TEAMS: the owner of "${team}/${name}" must be a-z, 0-9, dot, dash or underscore, up to 40 characters.`,
							);
						}
						owner = value.owner;
					}
				}
				if (typeof token !== "string" || token.length < MIN_TOKEN_LENGTH) {
					throw new Error(`TEAMS: the token of "${team}/${name}" must be at least ${MIN_TOKEN_LENGTH} characters.`);
				}
				if (credentials.some((other) => other.token === token)) {
					throw new Error(`TEAMS: the token of "${team}/${name}" is also used by someone else.`);
				}
				if (credentials.some((other) => other.team === team && other.name === name)) {
					throw new Error(`TEAMS: viewer "${team}/${name}" has the same name as a member of the team.`);
				}
				credentials.push({ team, name, role, token, owner });
			}
		}
	}
	if (!credentials.some((credential) => credential.role === "member")) {
		throw new Error("TEAMS has no members.");
	}

	return credentials;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export async function digest(value: string) {
	return Array.from(await sha256(value), (b) => b.toString(16).padStart(2, "0")).join("");
}
async function sha256(value: string): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

/** Compares two equal-length digests without stopping at the first difference. */
function sameDigest(a: Uint8Array, b: Uint8Array): boolean {
	let difference = 0;
	for (let i = 0; i < a.length; i++) {
		difference |= a[i] ^ b[i];
	}

	return difference === 0;
}

/**
 * Says who a request comes from: the team, name and role of the token it carries, or null for
 * no token or an unknown one. The header must be "Bearer <token>" (the scheme in any case); a bare
 * token counts as none. Every token is compared in constant time. Each route admits one role:
 * /mcp takes members only, and the people API takes viewers only.
 */
export async function identify(request: Request, credentials: Credential[]): Promise<Identity | null> {
	const presented = /^Bearer\s+(\S.*)$/i.exec(request.headers.get("Authorization") ?? "")?.[1] ?? "";
	if (!presented) {
		return null;
	}

	const presentedDigest = await sha256(presented);
	let match: Identity | null = null;
	for (const { team, name, role, token, hashed } of credentials) {
		if (
			sameDigest(
				presentedDigest,
				hashed ? Uint8Array.from(token.match(/../g)!, (b) => parseInt(b, 16)) : await sha256(token),
			)
		) {
			match = { team, name, role };
		}
	}

	return match;
}
