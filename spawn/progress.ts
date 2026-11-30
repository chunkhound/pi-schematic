import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";

export const DEFAULT_SPAWN_STALE_MS = 300000;

export function parseSpawnStaleMs(value: boolean | string | undefined): number {
	if (value === undefined) {
		return DEFAULT_SPAWN_STALE_MS;
	}
	if (typeof value !== "string" || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
		throw new Error("Invalid --spawn-stale-ms: expected a nonnegative decimal safe integer (0 disables warnings)");
	}
	return Number(value);
}

export interface SpawnProgressSnapshot {
	phase: "starting" | "model" | "tool" | "retry" | "compaction" | "settling";
	elapsedMs: number;
	quietMs: number;
	activeTools: { toolCallId: string; toolName: string }[];
	retry?: { attempt: number; maxAttempts: number; remainingDelayMs: number };
	warning: boolean;
	/** Stale threshold the child ran with (0 = no quiet/warn). Absent on results persisted before it was recorded. */
	staleMs?: number;
}

export function createSpawnProgress(startedAt: number): {
	observe(event: AgentSessionEvent, now: number): void;
	snapshot(now: number, staleMs: number): SpawnProgressSnapshot;
} {
	let phase: SpawnProgressSnapshot["phase"] = "starting";
	let lastActivity = startedAt;
	let retry: { attempt: number; maxAttempts: number; until: number } | undefined;
	const tools = new Map<string, string>();

	function activity(nextPhase: SpawnProgressSnapshot["phase"], now: number): void {
		phase = nextPhase;
		lastActivity = now;
		retry = undefined;
	}

	return {
		observe(event, now) {
			switch (event.type) {
				case "auto_retry_start":
				case "summarization_retry_scheduled":
					// Backoff grants grace, but is not fabricated model/tool activity.
					phase = "retry";
					retry = { attempt: event.attempt, maxAttempts: event.maxAttempts, until: now + Math.max(0, event.delayMs) };
					return;
				case "agent_start":
				case "turn_start":
					activity(tools.size > 0 ? "tool" : "model", now);
					return;
				case "message_start":
				case "message_update":
				case "message_end":
					if (event.message.role === "assistant") {
						activity(tools.size > 0 ? "tool" : "model", now);
					}
					return;
				case "tool_execution_start":
				case "tool_execution_update":
					tools.set(event.toolCallId, event.toolName);
					activity("tool", now);
					return;
				case "tool_execution_end":
					tools.delete(event.toolCallId);
					activity(tools.size > 0 ? "tool" : "model", now);
					return;
				case "compaction_start":
				case "summarization_retry_attempt_start":
					activity("compaction", now);
					return;
				case "agent_end":
				case "agent_settled":
				case "turn_end":
				case "auto_retry_end":
				case "compaction_end":
				case "summarization_retry_finished":
					// Only prompt settlement owns final spawn results; keep observing.
					activity("settling", now);
					return;
				case "entry_appended":
				case "queue_update":
				case "session_info_changed":
				case "thinking_level_changed":
				case "bash_execution_update":
					return;
			}
		},
		snapshot(now, staleMs) {
			return {
				phase,
				elapsedMs: Math.max(0, now - startedAt),
				quietMs: Math.max(0, now - lastActivity),
				activeTools: Array.from(tools, ([toolCallId, toolName]) => ({ toolCallId, toolName })),
				...(retry === undefined ? {} : { retry: { attempt: retry.attempt, maxAttempts: retry.maxAttempts, remainingDelayMs: Math.max(0, retry.until - now) } }),
				warning: staleMs > 0 && now - Math.max(lastActivity, retry?.until ?? lastActivity) >= staleMs,
			};
		},
	};
}
