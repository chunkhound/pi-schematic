import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export interface ProgressLineInput {
	phase: "starting" | "model" | "tool" | "retry" | "compaction" | "settling";
	quietMs: number;
	elapsedMs: number;
	staleMs: number;
	tools: string[]; // already-escaped labels
	retry?: { attempt: number; maxAttempts: number; remainingDelayMs: number };
	fresh: boolean; // false => "as of last update", no age
}

export interface ProgressLine {
	text: string;
	tone: "dim" | "warning";
}

const SEPARATOR = " · ";

function formatDuration(ms: number): string {
	const totalSeconds = Math.floor(ms / 1000);
	if (totalSeconds < 60) {
		return `${totalSeconds}s`;
	}
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return seconds === 0 ? `${minutes}m` : `${minutes}m${seconds}s`;
}

function toolSummary(tools: string[]): string | undefined {
	if (tools.length === 0) {
		return undefined;
	}
	const first = tools[0];
	return tools.length > 1 ? `${first} +${tools.length - 1}` : first;
}

function phaseWord(phase: ProgressLineInput["phase"]): string {
	switch (phase) {
		case "starting":
			return "starting";
		case "model":
			return "thinking";
		case "compaction":
			return "compacting";
		case "settling":
			return "settling";
		case "tool":
		case "retry":
			return "tool";
	}
}

interface Segments {
	head: string;
	age?: string;
	step?: string;
	elapsed?: string;
	tone: ProgressLine["tone"];
}

// Joins segments and, while too wide, drops elapsed first, then step.
// Head and age are never dropped; the final fallback is a hard truncation.
function fit({ head, age, step, elapsed, tone }: Segments, width: number): ProgressLine {
	const join = (withElapsed: boolean, withStep: boolean): string =>
		[head, age, withStep ? step : undefined, withElapsed ? elapsed : undefined].filter((p): p is string => p !== undefined).join(SEPARATOR);
	let text = join(true, true);
	if (visibleWidth(text) > width) {
		text = join(false, true);
	}
	if (visibleWidth(text) > width) {
		text = join(false, false);
	}
	return { text: truncateToWidth(text, width, "…"), tone };
}

export function formatProgressLine(input: ProgressLineInput, width: number): ProgressLine {
	const summary = toolSummary(input.tools);
	const elapsed = formatDuration(input.elapsedMs);

	if (input.phase === "retry") {
		const retry = input.retry;
		const head = retry ? `↻ retry ${retry.attempt}/${retry.maxAttempts} in ${formatDuration(retry.remainingDelayMs)}` : "↻ retry";
		return fit({ head, elapsed, tone: "dim" }, width);
	}

	if (input.staleMs > 0 && input.quietMs >= input.staleMs) {
		return fit(
			{
				head: `◐ quiet ${formatDuration(input.quietMs)}`,
				age: "still running",
				step: summary === undefined ? undefined : `last: ${summary}`,
				tone: "warning",
			},
			width,
		);
	}

	if (input.phase === "starting") {
		return fit({ head: "○ starting", elapsed, tone: "dim" }, width);
	}

	const head = `● ${summary ?? phaseWord(input.phase)}`;
	const age = input.fresh ? `active ${formatDuration(input.quietMs)} ago` : "as of last update";
	return fit({ head, age, elapsed, tone: "dim" }, width);
}
