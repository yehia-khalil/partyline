// Coalesce requests during a poll. A caller waits for a poll started after
// its request, even when a previous poll was already reading stale data.
export function serialRefresh(read: () => Promise<void>) {
	let running: Promise<void> | undefined;
	let queued: Promise<void> | undefined;
	function refresh(): Promise<void> {
		if (running) {
			queued ??= running.then(() => {
				queued = undefined;
				return refresh();
			});
			return queued;
		}
		running = read().finally(() => {
			running = undefined;
		});
		return running;
	}
	return refresh;
}
