import { contentText, type ModelThinkingLevel, type StopReason, type TextContent, type Usage } from "@earendil-works/pi-ai";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, type AgentSession } from "@earendil-works/pi-coding-agent";
import { formatByteCap } from "../notebook/store.js";

export type SpawnOutcome = "running" | "success" | "aborted" | "error";

export type SpawnRouteDetails =
	| { status: "inherited" }
	| { status: "routed"; group: string; provider: string; modelId: string }
	| { status: "unknown-fallback"; requestedGroup: string; provider: string; modelId: string };

export interface SpawnResultDetails {
	model: string;
	/** Effective child-session level after Pi applies model capability clamping. */
	thinking: ModelThinkingLevel;
	truncated: boolean;
	outcome: SpawnOutcome;
	route?: SpawnRouteDetails;
	stats?: Record<string, number>;
	statsUnavailable?: boolean;
	/** A resumed child only: how many messages the session held before this run. The live view shows only the messages after them. */
	priorMessageCount?: number;
}

export interface SpawnToolResult {
	content: TextContent[];
	details: SpawnResultDetails;
	usage: Usage;
	isError?: true;
}

/** Maps the failure stop reasons to their outcome; every other stop reason has none. */
export function getStopReasonOutcome(stopReason: StopReason | undefined): SpawnOutcome | undefined {
	if (stopReason === "aborted") {
		return "aborted";
	}
	if (stopReason === "error") {
		return "error";
	}
	return undefined;
}

/**
 * Returns all text blocks from the last assistant message, joined by newlines.
 */
export function getLastAssistantText(messages: AgentSession["messages"]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role !== "assistant") {
			continue;
		}
		const text = contentText(msg.content).trim();
		if (text) {
			return text;
		}
	}
	return "";
}

/**
 * Pi's truncateHead keeps whole lines only and returns no text when the first line alone exceeds the byte limit,
 * which would turn a single-line child answer into an empty result. Pi exports no byte-limited cut for one line
 * (truncateLine counts characters), so cut at the limit and back off to a character boundary.
 */
function cutToUtf8Bytes(text: string, maxBytes: number): string {
	const bytes = Buffer.from(text, "utf8");
	let end = Math.min(maxBytes, bytes.length);
	while (end > 0 && (bytes[end] & 0xc0) === 0x80) {
		end--;
	}
	return bytes.subarray(0, end).toString("utf8");
}

export function limitResultText(text: string): { text: string; truncated: boolean } {
	const lines = text.split("\n");
	const lineLimited = lines.length > DEFAULT_MAX_LINES ? lines.slice(0, DEFAULT_MAX_LINES).join("\n") : text;
	const truncated = lineLimited !== text || Buffer.byteLength(lineLimited, "utf8") > DEFAULT_MAX_BYTES;
	if (!truncated) {
		return { text, truncated: false };
	}
	const limitedText = cutToUtf8Bytes(lineLimited, DEFAULT_MAX_BYTES);
	const marker =
		`[Result truncated to ${DEFAULT_MAX_LINES} lines / ${formatByteCap(DEFAULT_MAX_BYTES)}. ` + `Spawn a new child with a narrower request if more is needed.]`;
	return { text: `${limitedText}\n\n${marker}`, truncated: true };
}

export function failureMessage(error: unknown): string {
	return error instanceof Error ? error.message || error.name : String(error);
}

export function describeAbort(reason: unknown): string {
	return reason === undefined ? "aborted" : failureMessage(reason);
}
