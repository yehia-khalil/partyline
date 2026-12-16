// A same-document navigation skips the app entry point. Restart the page for
// an invite so that it follows the same path as opening the link in a new tab.
export function invitationFromHash(hash: string) {
	return hash.match(/^#invite\/([0-9a-f]{64})$/)?.[1];
}
export function followInvitation(page: Pick<Location, "hash" | "reload">) {
	if (invitationFromHash(page.hash)) page.reload();
}
