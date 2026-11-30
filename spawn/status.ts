import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { disposeChildProgress, type SchematicState } from "../state.js";
import { Type } from "typebox";
import { DEFAULT_SPAWN_STALE_MS, type SpawnProgressSnapshot } from "./progress.js";
import { formatSpawnProgress, progressLabel } from "./progress-display.js";

/** Raw names are kept bounded in details; escaping happens only at display time. */
function boundLabel(value: string): string {
	return value.length > 160 ? `${value.slice(0, 148)}…[truncated]` : value;
}

function spawnStatus(state: SchematicState) {
	const children: { toolCallId: string; model: string; progress: SpawnProgressSnapshot; omittedTools: number }[] = [];
	for (const [toolCallId, monitor] of state.childProgress) {
		if (children.length === 50) {
			break;
		}
		const snapshot = monitor.snapshot();
		children.push({
			toolCallId: boundLabel(toolCallId),
			model: boundLabel(monitor.model),
			progress: {
				...snapshot,
				activeTools: snapshot.activeTools.slice(0, 20).map((tool) => ({ toolCallId: boundLabel(tool.toolCallId), toolName: boundLabel(tool.toolName) })),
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
	if (Buffer.byteLength(text, "utf8") > 16384) {
		const suffix = "\n[status text truncated; remaining text omitted; see bounded details]";
		let prefix = "";
		let bytes = 0;
		for (const char of text) {
			bytes += Buffer.byteLength(char, "utf8");
			if (bytes > 16384 - Buffer.byteLength(suffix, "utf8")) {
				break;
			}
			prefix += char;
		}
		text = prefix + suffix;
	}
	return { content: [{ type: "text" as const, text }], details: { children, omittedChildren } };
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
			ctx.ui.notify(spawnStatus(state).content[0].text, "info");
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
