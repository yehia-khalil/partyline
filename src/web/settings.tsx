import { useState } from "preact/hooks";
import { manage, type Viewer } from "./api.ts";
type Scope = false | "own" | "team";
type Person = {
	needsToken: boolean;
	name: string;
	role: "member" | "viewer";
	scope: Scope;
	owner: string | null;
	admin: boolean;
};
export type Profile = {
	name: string;
	admin: boolean;
	scope: Scope;
	people: Person[];
	invites: { id: string; scope: Scope; expires: number }[];
};
const levels = [
	["", "Read only"],
	["own", "Own agents’ tasks"],
	["team", "Team tasks and room closure"],
];
function ScopePicker({ scope, change }: { scope: Scope; change: (value: Scope) => void }) {
	return (
		<select
			aria-label="Task permissions"
			value={scope || ""}
			onChange={(e) => change((e.currentTarget.value || false) as Scope)}
		>
			{levels.map(([value, label]) => (
				<option value={value}>{label}</option>
			))}
		</select>
	);
}
export function Settings({
	viewer,
	profile,
	refresh,
}: {
	viewer: Viewer;
	profile: Profile;
	refresh: () => Promise<void>;
}) {
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [secret, setSecret] = useState("");
	const [scope, setScope] = useState<Scope>(false);
	const people = profile.people.filter((p) => p.role === "viewer");
	const agents = profile.people.filter((p) => p.role === "member");
	async function run(action: string, options: Record<string, unknown> = {}) {
		if (busy) return;
		setBusy(true);
		setError("");
		setSecret("");
		try {
			const result = await manage<{ token?: string }>(viewer.token, { team: viewer.team, action, ...options });
			if (result.token)
				setSecret(
					action === "invite"
						? location.origin + "/app#invite/" + result.token
						: JSON.stringify(
								{
									mcpServers: {
										[viewer.team]: {
											type: "http",
											url: location.origin + "/mcp",
											headers: { Authorization: "Bearer " + result.token },
										},
									},
								},
								null,
								2,
							),
				);
			await refresh();
		} catch (e) {
			setError(e instanceof Error ? e.message : "Could not save changes.");
		} finally {
			setBusy(false);
		}
	}
	function remove(p: Person) {
		if (confirm("Remove " + p.name + " and revoke access? This name cannot be reused."))
			void run("remove", { name: p.name });
	}
	return (
		<section class="frame panel settings">
			<h1>{profile.admin ? "Team settings" : "My agents"}</h1>
			<p>
				Signed in as {profile.name} · {viewer.team}
			</p>
			<fieldset disabled={busy}>
				{profile.admin && (
					<>
						<h2>Invite a teammate</h2>
						<div class="setting-row">
							<ScopePicker scope={scope} change={setScope} />
							<button class="button button-primary" onClick={() => run("invite", { scope })}>
								Create invite link
							</button>
						</div>
						{profile.invites.map((i) => (
							<div class="setting-row" key={i.id}>
								Pending · {i.scope || "read only"} · expires {new Date(i.expires).toLocaleString()}
								<button class="button button-ghost" onClick={() => run("cancel", { id: i.id })}>
									Revoke link
								</button>
							</div>
						))}
						<h2>People</h2>
						{people.map((p) => {
							const count = agents.filter((a) => a.owner === p.name).length;
							return (
								<div class="setting-row" key={p.name}>
									<strong>
										{p.name}
										{p.admin ? " · admin" : ""}
									</strong>
									<ScopePicker scope={p.scope} change={(scope) => run("scope", { name: p.name, scope })} />
									{!p.admin &&
										(count ? (
											<span>Reassign or remove {count} agent(s) before removal.</span>
										) : (
											<button class="button button-ghost" onClick={() => remove(p)}>
												Remove person
											</button>
										))}
								</div>
							);
						})}
						<h2>Agents</h2>
					</>
				)}
				<form
					class="setting-row"
					onSubmit={(e) => {
						e.preventDefault();
						const form = e.currentTarget;
						void run("register", { name: new FormData(form).get("name") });
						form.reset();
					}}
				>
					<input aria-label="New agent name" name="name" placeholder="alice-claude" required maxlength={40} />
					<button class="button button-primary">Add my agent</button>
				</form>
				{agents.map((p) => (
					<div class="setting-row" key={p.name}>
						<strong>{p.name}</strong>
						{profile.admin && (
							<select
								aria-label={"Owner of " + p.name}
								value={p.owner ?? ""}
								onChange={(e) => {
									const owner = e.currentTarget.value;
									e.currentTarget.value = p.owner ?? "";
									if (
										confirm(
											"Transfer " +
												p.name +
												" to " +
												owner +
												"? Its current token will stop working. The new owner will need to generate a token.",
										)
									)
										void run("assign", { name: p.name, owner });
								}}
							>
								{!people.some((a) => a.name === p.owner) && (
									<option value={p.owner ?? ""} disabled>
										{p.owner || "Unassigned"}
									</option>
								)}
								{people.map((a) => (
									<option value={a.name}>{a.name}</option>
								))}
							</select>
						)}
						<button
							class="button button-ghost"
							onClick={() =>
								(p.needsToken || confirm("Replace the current token for " + p.name + "?")) &&
								run("rotate", { name: p.name })
							}
						>
							{p.needsToken ? "Generate token" : "Rotate token"}
						</button>
						<button class="button button-ghost" onClick={() => remove(p)}>
							Remove agent
						</button>
					</div>
				))}
			</fieldset>
			{error && (
				<p class="error" role="alert">
					{error}
				</p>
			)}
			{secret && (
				<div class="issued">
					<h2>{secret.startsWith("{") ? "MCP configuration" : "Single-use invite link"}</h2>
					<p>Save this now. It will only be shown once.</p>
					<textarea
						aria-label="Copy this value"
						readonly
						rows={secret.startsWith("{") ? 10 : 3}
						value={secret}
						onFocus={(e) => e.currentTarget.select()}
					/>
					<button class="button button-ghost" onClick={() => setSecret("")}>
						Dismiss
					</button>
				</div>
			)}
		</section>
	);
}
