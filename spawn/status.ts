import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { disposeChildProgress, type SchematicState } from "../state.js";
import { Type } from "typebox";
import { DEFAULT_SPAWN_STALE_MS, type SpawnProgressSnapshot } from "./progress.js";
import { boundRaw, formatSpawnProgress, progressLabel } from "./progress-display.js";
import { formatDuration, progressSegments } from "./progress-line.js";
import type { SpawnMonitor } from "./monitor.js";

const STATUS_TEXT_MAX_BYTES = 16384;
const STATUS_ROWS_MAX = 10;

/** Keeps display text within the byte budget, cutting on a character boundary. */
function capBytes(text: string): string {
	if (Buffer.byteLength(text, "utf8") <= STATUS_TEXT_MAX_BYTES) {
		return text;
	}
	const suffix = "\n[status text truncated; remaining text omitted; see bounded details]";
	let prefix = "";
	let bytes = 0;
	for (const char of text) {
		bytes += Buffer.byteLength(char, "utf8");
		if (bytes > STATUS_TEXT_MAX_BYTES - Buffer.byteLength(suffix, "utf8")) {
			break;
		}
		prefix += char;
	}
	return prefix + suffix;
}

/** `/spawn-status` rows: the same words as the inline progress line, one aligned row per child. */
function statusRows(monitors: [string, SpawnMonitor][]): string {
	if (monitors.length === 0) {
		return "No active child agents.";
	}
	const rows = monitors.slice(0, STATUS_ROWS_MAX).map(([id, monitor]) => {
		const snapshot = monitor.snapshot();
		const segments = progressSegments({
			phase: snapshot.phase,
			quietMs: snapshot.quietMs,
			elapsedMs: snapshot.elapsedMs,
			staleMs: snapshot.staleMs ?? 0,
			warning: snapshot.warning,
			tools: snapshot.activeTools.map((tool) => progressLabel(tool.toolName)),
			retry: snapshot.retry,
			fresh: true,
		});
		const parts = [segments.head, segments.age, segments.step, `elapsed ${formatDuration(snapshot.elapsedMs)}`].filter(
			(part): part is string => part !== undefined,
		);
		return { label: progressLabel(id), detail: parts.join(" · ") };
	});
	const width = Math.max(...rows.map((row) => visibleWidth(row.label)));
	const lines = rows.map((row) => `${row.label}${" ".repeat(width - visibleWidth(row.label))}   ${row.detail}`);
	if (monitors.length > STATUS_ROWS_MAX) {
		lines.push(`+${monitors.length - STATUS_ROWS_MAX} more`);
	}
	return lines.join("\n");
}

function spawnStatus(state: SchematicState) {
	const children: { toolCallId: string; model: string; progress: SpawnProgressSnapshot; omittedTools: number }[] = [];
	for (const [toolCallId, monitor] of state.childProgress) {
		if (children.length === 50) {
			break;
		}
		const snapshot = monitor.snapshot();
		children.push({
			toolCallId: boundRaw(toolCallId),
			model: boundRaw(monitor.model),
			progress: {
				...snapshot,
				activeTools: snapshot.activeTools.slice(0, 20).map((tool) => ({ toolCallId: boundRaw(tool.toolCallId), toolName: boundRaw(tool.toolName) })),
			},
			omittedTools: Math.max(0, snapshot.activeTools.length - 20),
		});
	}
	const omittedChildren = Math.max(0, state.childProgress.size - children.length);
	let text =
		children.length === 0
			? "No active child agents."
			: children
					.map(
						(child) =>
							`${progressLabel(child.toolCallId)} (${progressLabel(child.model)}): ${formatSpawnProgress(child.progress)}${child.omittedTools > 0 ? `; ${child.omittedTools} tools omitted` : ""}`,
					)
					.join("\n");
	if (omittedChildren > 0) {
		text += `\n${omittedChildren} children omitted.`;
	}
	return { content: [{ type: "text" as const, text: capBytes(text) }], details: { children, omittedChildren } };
}

export function registerSpawnProgress(pi: ExtensionAPI, state: SchematicState): void {
	pi.registerFlag("spawn-stale-ms", {
		description: "Warn after this many milliseconds without observed child activity (0 disables warnings)",
		type: "string",
		default: String(DEFAULT_SPAWN_STALE_MS),
	});
	pi.registerCommand("spawn-status", {
		description: "Show active child progress without waiting for idle",
		handler: (_args, ctx) => {
			ctx.ui.notify(capBytes(statusRows([...state.childProgress])), "info");
			return Promise.resolve();
		},
	});
	pi.registerTool({
		name: "spawn_status",
		label: "Spawn status",
		description: "Read active child progress. Silence is not failure. Cannot interrupt a blocked foreground spawn.",
		parameters: Type.Object({}),
		execute: () => Promise.resolve(spawnStatus(state)),
	});
	pi.on("session_start", () => {
		disposeChildProgress(state);
	});
	pi.on("session_shutdown", () => {
		disposeChildProgress(state);
	});
}
