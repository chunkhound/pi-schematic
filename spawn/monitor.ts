import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { createSpawnProgress, type SpawnProgressSnapshot } from "./progress.js";

export interface SpawnMonitor {
	session: AgentSession;
	model: string;
	snapshot(): SpawnProgressSnapshot;
	dispose(): void;
}

/** Observation only: silence never aborts or settles a child. */
export function startSpawnMonitor(options: {
	session: AgentSession;
	model: string;
	staleMs: number;
	isCurrent: () => boolean;
	publish: (snapshot: SpawnProgressSnapshot, transition: "progress" | "warning" | "resumed") => void;
	onDispose: () => void;
}): SpawnMonitor {
	const tracker = createSpawnProgress(performance.now());
	let disposed = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let unsubscribe: (() => void) | undefined;
	let warned = false;
	let deadline = performance.now() + options.staleMs;
	const snapshot = () => tracker.snapshot(performance.now(), options.staleMs);
	const safely = (callback: () => void) => {
		try {
			callback();
		} catch {
			/* Observers cannot fail a child or the host. */
		}
	};
	const dispose = () => {
		if (disposed) {
			return;
		}
		disposed = true;
		clearTimeout(timer);
		safely(() => unsubscribe?.());
		safely(options.onDispose);
	};
	const current = () => {
		if (disposed) {
			return false;
		}
		try {
			if (options.isCurrent()) {
				return true;
			}
		} catch {
			/* Treat failed ownership checks as lost ownership. */
		}
		dispose();
		return false;
	};
	const publish = (value: SpawnProgressSnapshot, transition: "progress" | "warning" | "resumed") => {
		if (current()) {
			safely(() => {
				options.publish(value, transition);
			});
		}
	};
	const schedule = () => {
		clearTimeout(timer);
		if (!current() || options.staleMs === 0 || warned) {
			return;
		}
		// Node clamps overflowing delays to 1ms; long deadlines need bounded hops.
		timer = setTimeout(
			() => {
				if (!current()) {
					return;
				}
				const value = snapshot();
				if (value.warning) {
					warned = true;
					publish(value, "warning");
				} else {
					schedule();
				}
			},
			Math.max(1, Math.min(2147483647, deadline - performance.now())),
		);
		timer.unref();
	};
	// The guard supports intentionally partial session doubles. Real sessions subscribe.
	if (typeof options.session.subscribe === "function") {
		unsubscribe = options.session.subscribe((event) => {
			if (!current()) {
				return;
			}
			const now = performance.now();
			const before = tracker.snapshot(now, options.staleMs);
			tracker.observe(event, now);
			const after = tracker.snapshot(now, options.staleMs);
			if (event.type === "auto_retry_start" || event.type === "summarization_retry_scheduled") {
				deadline = now + (after.retry?.remainingDelayMs ?? 0) + options.staleMs;
			} else if (after.quietMs === 0) {
				deadline = now + options.staleMs;
			}
			if (warned && !after.warning) {
				warned = false;
				publish(after, "resumed");
			} else if (
				before.phase !== after.phase ||
				JSON.stringify(before.activeTools) !== JSON.stringify(after.activeTools) ||
				event.type === "auto_retry_start" ||
				event.type === "summarization_retry_scheduled"
			) {
				publish(after, "progress");
			}
			schedule();
		});
	}
	schedule();
	return { session: options.session, model: options.model, snapshot, dispose };
}
