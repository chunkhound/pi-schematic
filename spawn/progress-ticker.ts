export interface ProgressTicker {
	subscribe(cb: () => void): () => void;
	size(): number;
}

interface Subscription {
	cb: () => void;
}

export function createProgressTicker(intervalMs = 1000): ProgressTicker {
	// Each subscribe() gets its own entry so the same callback can be subscribed twice.
	const subscriptions = new Set<Subscription>();
	let timer: ReturnType<typeof setInterval> | undefined;

	const tick = (): void => {
		for (const sub of [...subscriptions]) {
			try {
				sub.cb();
			} catch {
				// A failing subscriber must not stop the others.
			}
		}
	};

	return {
		subscribe(cb) {
			const sub: Subscription = { cb };
			subscriptions.add(sub);
			if (!timer) {
				timer = setInterval(tick, intervalMs);
				timer.unref();
			}
			return () => {
				if (!subscriptions.delete(sub)) {
					return;
				}
				if (subscriptions.size === 0 && timer) {
					clearInterval(timer);
					timer = undefined;
				}
			};
		},
		size() {
			return subscriptions.size;
		},
	};
}
