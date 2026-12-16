import { DurableObject } from "cloudflare:workers";
import { openDirectory, type DirectoryState, type Directory } from "../core/directory.ts";

export class TeamDirectory extends DurableObject<Env> {
	private directory!: Directory;
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.blockConcurrencyWhile(async () => {
			const kv = ctx.storage.kv;
			this.directory = await openDirectory(
				{
					read: () => kv.get<DirectoryState>("teams") ?? null,
					write: (state) => kv.put("teams", state),
				},
				env.TEAMS,
				(env as Env & { ADMIN_TOKEN?: string }).ADMIN_TOKEN,
			);
		});
	}
	async accounts() {
		return this.directory.accounts();
	}
	async fetch(request: Request) {
		return this.directory.fetch(request);
	}
}
