import "./styles/settings.css";
import { Squiggle } from "./ui.tsx";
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
function ScopePicker({ scope, change, label }: { label: string; scope: Scope; change: (value: Scope) => void }) {
	return (
		<select aria-label={label} value={scope || ""} onChange={(e) => change((e.currentTarget.value || false) as Scope)}>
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
		<section class="settings">
			<header class="settings-heading">
				<h1 class="page-title">{profile.admin ? "Team settings" : "My agents"}</h1>
				<span>
					Signed in as <strong>{profile.name}</strong>
				</span>
			</header>
			<fieldset class="frame" disabled={busy}>
				{profile.admin && (
					<>
						<section class="invite-band">
							<div class="settings-line">
								<div>
									<h2>Invite a teammate</h2>
									<p>Share a single-use link that expires in 24 hours.</p>
								</div>
								<ScopePicker label="Invite permissions" scope={scope} change={setScope} />
								<button class="button button-primary" onClick={() => run("invite", { scope })}>
									Create invite link
								</button>
							</div>
							{profile.invites.map((i) => (
								<div class="pending-invite" key={i.id}>
									<span>
										Pending · {levels.find(([value]) => value === (i.scope || ""))?.[1]} · Expires{" "}
										{new Date(i.expires).toLocaleString()}
									</span>
									<button class="button button-ghost" onClick={() => run("cancel", { id: i.id })}>
										Revoke link
									</button>
								</div>
							))}
						</section>
						<section class="directory-block">
							<h2>
								People <Squiggle waves={2} tone="teal" />
							</h2>
							<div class="directory-row column-labels" aria-hidden="true">
								<span>Name</span>
								<span>Task permissions</span>
							</div>
							{people.map((p) => {
								const count = agents.filter((a) => a.owner === p.name).length;
								return (
									<div class="directory-row" key={p.name}>
										<div class="identity">
											<span class="initial" aria-hidden="true">
												{p.name.charAt(0).toUpperCase()}
											</span>
											<strong>{p.name}</strong>
											{p.admin && <span class="admin-label">Admin</span>}
										</div>
										<label class="setting-control">
											<span>Task permissions</span>
											<ScopePicker
												label={"Task permissions for " + p.name}
												scope={p.scope}
												change={(scope) => run("scope", { name: p.name, scope })}
											/>
										</label>
										{!p.admin &&
											(count ? (
												<span class="removal-hint">
													To remove {p.name}, first transfer or remove{" "}
													{count === 1 ? "their agent" : "their " + count + " agents"}.
												</span>
											) : (
												<button class="remove-action" onClick={() => remove(p)}>
													Remove person
												</button>
											))}
									</div>
								);
							})}
						</section>
					</>
				)}
				<section class="directory-block">
					<form
						class="settings-line add-agent"
						onSubmit={(e) => {
							e.preventDefault();
							const form = e.currentTarget;
							void run("register", { name: new FormData(form).get("name") });
							form.reset();
						}}
					>
						<div>
							{profile.admin ? (
								<h2>
									Agents <Squiggle waves={2} tone="yellow" />
								</h2>
							) : (
								<h2>Connect an agent</h2>
							)}
							<p>Add an agent to get its MCP configuration.</p>
						</div>
						<input
							aria-label="New agent name"
							name="name"
							placeholder={
								agents.some((agent) => agent.name === profile.name + "-claude")
									? "New agent name"
									: profile.name + "-claude"
							}
							required
							maxlength={40}
						/>
						<button class="button button-primary">Add my agent</button>
					</form>
					{agents.length > 0 && (
						<div class="directory-row column-labels" aria-hidden="true">
							<span>Agent name</span>
							{profile.admin && <span>Owner</span>}
						</div>
					)}
					{agents.map((p) => (
						<div class="directory-row agent-row" key={p.name}>
							<div class="identity">
								<span class="agent-icon" aria-hidden="true">
									<svg
										width="22"
										height="22"
										viewBox="0 0 24 24"
										fill="none"
										stroke="currentColor"
										stroke-width="2"
										stroke-linecap="round"
									>
										<rect x="3" y="6" width="18" height="14" rx="4" />
										<path d="M12 6V3M8.5 12v2m7-2v2M1 12v3m22-3v3" />
									</svg>
								</span>
								<strong>{p.name}</strong>
							</div>
							{profile.admin && (
								<label class="setting-control">
									<span>Owner</span>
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
								</label>
							)}
							<div class="agent-actions">
								<button
									class="button button-ghost"
									onClick={() =>
										(p.needsToken || confirm("Replace the current token for " + p.name + "?")) &&
										run("rotate", { name: p.name })
									}
								>
									{p.needsToken ? "Generate token" : "Rotate token"}
								</button>
								<button class="remove-action" onClick={() => remove(p)}>
									Remove agent
								</button>
							</div>
						</div>
					))}
				</section>
			</fieldset>
			{error && (
				<p class="error" role="alert">
					{error}
				</p>
			)}
			{secret && (
				<div
					class="issued frame panel"
					ref={(el) => {
						if (el) el.scrollIntoView({ block: "nearest" });
					}}
				>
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
