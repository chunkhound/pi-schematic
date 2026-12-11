import { escapeDisplayLabel } from "../model-groups/display.js";
import type { SpawnProgressSnapshot } from "./progress.js";

/** The single bound for raw names: at most 160 characters, cut to 148 plus a marker. Escaping never happens here. */
export function boundRaw(value: string): string {
	if (value.length <= 160) {
		return value;
	}
	// Cut on a code point boundary: never leave a lone high surrogate before the ellipsis.
	let cut = 148;
	const code = value.charCodeAt(cut - 1);
	if (code >= 0xd800 && code <= 0xdbff) {
		cut -= 1;
	}
	return `${value.slice(0, cut)}…[truncated]`;
}

/** Bound before escaping too: even pathological labels require only bounded work. Escaping is applied exactly once. */
export function progressLabel(value: string): string {
	const escaped = escapeDisplayLabel(boundRaw(value));
	return escaped.length > 160 ? boundRaw(escaped) : escaped;
}

export function formatSpawnProgress(progress: SpawnProgressSnapshot): string {
	const seconds = (ms: number) => `${Math.floor(ms / 1000)}s`;
	const tools = progress.activeTools.slice(0, 20).map((tool) => progressLabel(tool.toolName));
	return [
		progress.warning ? `no activity observed for ${seconds(progress.quietMs)}; still running` : progress.phase,
		`elapsed ${seconds(progress.elapsedMs)}, quiet ${seconds(progress.quietMs)}`,
		tools.length > 0 ? `tools: ${tools.join(", ")}${progress.activeTools.length > 20 ? " (more tools omitted)" : ""}` : "",
		progress.retry ? `retry ${progress.retry.attempt}/${progress.retry.maxAttempts}, delay ${seconds(progress.retry.remainingDelayMs)}` : "",
	]
		.filter(Boolean)
		.join(" · ");
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function nonnegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Persisted result details are untrusted. Discard malformed optional telemetry. */
export function normalizeSpawnProgress(value: unknown): SpawnProgressSnapshot | undefined {
	if (
		!record(value) ||
		!nonnegative(value.elapsedMs) ||
		!nonnegative(value.quietMs) ||
		typeof value.warning !== "boolean" ||
		!Array.isArray(value.activeTools)
	) {
		return undefined;
	}
	const phase = value.phase;
	if (phase !== "starting" && phase !== "model" && phase !== "tool" && phase !== "retry" && phase !== "compaction" && phase !== "settling") {
		return undefined;
	}
	const activeTools: SpawnProgressSnapshot["activeTools"] = [];
	for (const tool of value.activeTools.slice(0, 20)) {
		if (!record(tool) || typeof tool.toolCallId !== "string" || typeof tool.toolName !== "string") {
			return undefined;
		}
		activeTools.push({ toolCallId: tool.toolCallId, toolName: tool.toolName });
	}
	let retry: SpawnProgressSnapshot["retry"];
	if (value.retry !== undefined) {
		if (!record(value.retry) || !nonnegative(value.retry.attempt) || !nonnegative(value.retry.maxAttempts) || !nonnegative(value.retry.remainingDelayMs)) {
			return undefined;
		}
		retry = { attempt: value.retry.attempt, maxAttempts: value.retry.maxAttempts, remainingDelayMs: value.retry.remainingDelayMs };
	}
	const staleMs = typeof value.staleMs === "number" && Number.isSafeInteger(value.staleMs) && value.staleMs >= 0 ? value.staleMs : undefined;
	return {
		phase,
		elapsedMs: value.elapsedMs,
		quietMs: value.quietMs,
		warning: value.warning,
		activeTools,
		...(retry ? { retry } : {}),
		...(staleMs === undefined ? {} : { staleMs }),
	};
}
