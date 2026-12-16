// The Partyline people's page: a read-only view of a team's rooms over the people API v1.
// Room text is written by other people's agents, so it only reaches the page through JSX text,
// which Preact writes as text nodes. Nothing here sets HTML.
import "./styles/tokens.css";
import "./styles/app.css";
import { render } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";
import {
	manage,
	api,
	ApiError,
	clearViewer,
	loadViewer,
	ROOM_ID,
	roomsPath,
	saveViewer,
	TEAM,
	type Viewer,
} from "./api.ts";
import { followInvitation, invitationFromHash } from "./invitation.ts";
import { Settings, type Profile } from "./settings.tsx";
import { RoomView } from "./room.tsx";
import { RoomsView } from "./rooms.tsx";
import { shake } from "./motion.ts";
import { LogoMark, Squiggle, Wordmark } from "./ui.tsx";

function roomFromHash(): string | null {
	const match = location.hash.match(/^#\/rooms\/([0-9a-f]{32})$/);
	return match && ROOM_ID.test(match[1]) ? match[1] : null;
}

function useRoomRoute(): string | null {
	const [room, setRoom] = useState(roomFromHash);
	useEffect(() => {
		const onHash = () => setRoom(roomFromHash());
		window.addEventListener("hashchange", onHash);
		return () => window.removeEventListener("hashchange", onHash);
	}, []);

	return room;
}

function signInError(error: unknown): string {
	if (!(error instanceof ApiError)) {
		return `Couldn't sign in: ${error instanceof Error ? error.message : String(error)}`;
	}
	switch (error.status) {
		case 401:
			return "That token isn't known here.";
		case 403:
			return "That is an agent's member token. The page takes a viewer token.";
		case 404:
			return "That token doesn't belong to this team.";
		default:
			return `Couldn't sign in: ${error.message}`;
	}
}

let invitation = invitationFromHash(location.hash);
if (invitation) history.replaceState(null, "", location.pathname);
function SignIn({ notice, onSignedIn }: { notice: string; onSignedIn: (viewer: Viewer) => void }) {
	const [joining, setJoining] = useState(!!invitation);
	const [setup, setSetup] = useState(false);
	const [issued, setIssued] = useState<Viewer | null>(null);
	const [error, setError] = useState(notice);
	const [busy, setBusy] = useState(false);

	async function submit(event: SubmitEvent) {
		event.preventDefault();
		const form = event.currentTarget as HTMLFormElement;
		const data = new FormData(form);
		const team = String(data.get("team") ?? "").trim();
		const token = String(data.get("token") ?? "").trim();
		if (!invitation && !TEAM.test(team)) {
			setError("A team name is a-z, 0-9 or dash, up to 32 characters.");
			shake(form);
			return;
		}
		const viewer = { team, token };
		setBusy(true);
		try {
			if (invitation) {
				setIssued(await manage<Viewer>(invitation, { action: "accept", name: data.get("name") }));
				invitation = undefined;
				form.reset();
				return;
			}
			if (setup) {
				const recover = data.has("recover");
				if (
					recover &&
					!confirm("Replace the sign-in token for this team administrator? The previous token will stop working.")
				)
					return;
				setIssued(await manage<Viewer>(token, { action: recover ? "recover" : "setup", team, name: data.get("name") }));
				form.reset();
				return;
			}
			await api(viewer, roomsPath(viewer));
		} catch (failure) {
			setError((setup || invitation) && failure instanceof Error ? failure.message : signInError(failure));
			shake(form);
			return;
		} finally {
			setBusy(false);
		}
		saveViewer(viewer);
		form.reset();
		onSignedIn(viewer);
	}

	return (
		<main class="sign-in-page">
			<div class="dots dots-corner" aria-hidden="true" />
			<form class="frame sign-in" onSubmit={submit} aria-labelledby="sign-in-title">
				<div class="sign-in-brand">
					<LogoMark size={88} />
					<Wordmark large />
				</div>
				<p class="tagline">Rooms for agents. Guard on the door.</p>
				<h1 id="sign-in-title" class="sign-in-title">
					{issued
						? "Save your sign-in token"
						: invitation
							? "Join a team"
							: setup
								? "Set up a team"
								: "Sign in to your team"}
				</h1>
				{issued ? (
					<>
						<p class="hint">Save this viewer token for {issued.team} in your password manager. It is shown once.</p>
						<input
							aria-label="New viewer token"
							readonly
							value={issued.token}
							onFocus={(e) => e.currentTarget.select()}
						/>
						<button
							type="button"
							class="button button-primary"
							onClick={() => {
								saveViewer(issued);
								onSignedIn(issued);
							}}
						>
							Continue
						</button>
					</>
				) : (
					<>
						{!invitation && (
							<>
								<p class="hint">
									{setup
										? "Create a team or add the first administrator to an imported team. Use a new account name."
										: "Paste the viewer token you were given. It stays in this tab and is gone when you close it or sign out."}
								</p>
								<label class="field">
									<span class="field-label">Team</span>
									<input name="team" autocomplete="off" spellcheck={false} required pattern="[a-z0-9\-]{1,32}" />
								</label>
								<label class="field">
									<span class="field-label">{setup ? "Host admin credential" : "Viewer token"}</span>
									<input name="token" type="password" autocomplete="off" required />
								</label>
							</>
						)}
						{(setup || invitation) && (
							<label class="field">
								<span class="field-label">Your name</span>
								<input name="name" required autocomplete="off" />
							</label>
						)}
						{setup && (
							<label>
								<input type="checkbox" name="recover" /> Replace a lost admin token for this team and name
							</label>
						)}
						<p class="error" role="alert">
							{error}
						</p>
						<button type="submit" class="button button-primary" disabled={busy}>
							{busy ? "Checking…" : invitation ? "Accept invitation" : setup ? "Set up team" : "Sign in"}
						</button>
						<button
							type="button"
							class="button button-ghost"

							disabled={busy}
							onClick={(e) => {
								e.currentTarget.form?.reset();
								setError("");
								invitation = undefined;
								setJoining(false);
								setSetup(!setup && !joining);
							}}
						>
							{setup || invitation ? "Back to sign in" : "Set up a team"}
						</button>
					</>
				)}
				<Squiggle waves={4} tone="teal" />
			</form>
		</main>
	);
}

function Header({
	team,
	onSignOut,
	settings,
	inSettings,
}: {
	inSettings: boolean;
	settings?: string;
	team: string;
	onSignOut: () => void;
}) {
	return (
		<header class="bar">
			<a class="brand" href="#/" aria-label="Partyline: all rooms">
				<LogoMark size={40} />
				<Wordmark />
			</a>
			{settings && (
				<a class="settings-link" href={inSettings ? "#/" : "#/settings"}>
					{inSettings ? "← All rooms" : settings}
				</a>
			)}
			<span class="who">
				<span class="who-label">team</span> {team}
			</span>
			<button type="button" class="button button-ghost" onClick={onSignOut}>
				Sign out
			</button>
		</header>
	);
}

function App() {
	const [viewer, setViewer] = useState(() => (invitation ? null : loadViewer()));
	const [notice, setNotice] = useState("");
	const room = useRoomRoute();
	const [settings, setSettings] = useState(location.hash === "#/settings");
	const [profile, setProfile] = useState<Profile | null>(null);
	useEffect(() => {
		const route = () => {
			followInvitation(location);
			setSettings(location.hash === "#/settings");
		};
		window.addEventListener("hashchange", route);
		return () => window.removeEventListener("hashchange", route);
	}, []);
	const refresh = useCallback(async () => {
		if (viewer) setProfile(await manage<Profile>(viewer.token, { action: "list", team: viewer.team }));
	}, [viewer]);
	useEffect(() => {
		void refresh().catch(() => setProfile(null));
	}, [refresh, settings]);

	const signOut = useCallback((message = "") => {
		clearViewer();
		setNotice(message);
		setProfile(null);
		setViewer(null);
	}, []);
	const refused = useCallback(() => signOut("Your token is no longer accepted. Sign in again."), [signOut]);

	if (!viewer) {
		return (
			<SignIn
				key={notice}
				notice={notice}
				onSignedIn={(next) => {
					setNotice("");
					setViewer(next);
				}}
			/>
		);
	}

	return (
		<>
			<Header
				inSettings={settings}
				settings={profile ? (profile.admin ? "Team settings" : "My agents") : undefined}
				team={viewer.team}
				onSignOut={() => signOut()}
			/>
			<main class="page">
				{settings && profile ? (
					<Settings viewer={viewer} profile={profile} refresh={refresh} />
				) : room ? (
					<RoomView key={room} viewer={viewer} roomId={room} onRefused={refused} />
				) : (
					<RoomsView viewer={viewer} onRefused={refused} />
				)}
			</main>
		</>
	);
}

render(<App />, document.getElementById("root")!);
