// Codex reports file operations as one apply_patch call. The most restrictive
// path wins, including both sides of a move. No patch contents go to the log.
export function weighPatch(command, cwd, weigh) {
	const deny = { weight: "approve", guarded: false };
	if (typeof command !== "string" || !cwd) return deny;
	const lines = command.trim().split(/\r?\n/);
	if (lines.shift() !== "*** Begin Patch" || lines.pop() !== "*** End Patch") return deny;
	let result;
	let operation;
	for (const line of lines) {
		if (!line.startsWith("*** ")) continue;
		if (line === "*** End of File") continue;
		const header = /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/.exec(line);
		if (!header || !header[2].trim()) return deny;
		const [, kind, path] = header;
		if (kind === "Move to" && operation !== "Update File") return deny;
		operation = kind;
		const file_path = path.trim();
		const next = { ...weigh(kind === "Add File" ? "Write" : "Edit", { file_path }, cwd), file_path };
		if (kind === "Delete File") next.weight = "approve";
		if (next.weight === "approve") return next;
		if (!result || next.weight === "notify") result = next;
	}
	return result ?? deny;
}
