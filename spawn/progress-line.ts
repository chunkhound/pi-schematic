import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export interface ProgressLineInput {
	phase: "starting" | "model" | "tool" | "retry" | "compaction" | "settling";
	quietMs: number;
	elapsedMs: number;
	staleMs: number;
	tools: string[]; // already-escaped labels
	retry?: { attempt: number; maxAttempts: number; remainingDelayMs: number };
	fresh: boolean; // false => "as of last update", no age
	/** Authoritative quiet decision when the caller already has one (e.g. a monitor snapshot). */
	warning?: boolean;
}

export interface ProgressLine {
	text: string;
	tone: "dim" | "warning";
}

const SEPARATOR = " · ";

export function formatDuration(ms: number): string {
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

// Retry returns its own head before reaching here, so this takes only the non-retry phases.
function phaseWord(phase: Exclude<ProgressLineInput["phase"], "retry">): string {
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
			return "tool";
	}
}

export interface Segments {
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

/** The words and parts of a progress line, before any width fitting. Shared by the inline line and `/spawn-status` rows. */
export function progressSegments(input: ProgressLineInput): Segments {
	const summary = toolSummary(input.tools);
	const elapsed = formatDuration(input.elapsedMs);

	if (input.phase === "retry") {
		const retry = input.retry;
		// Once the backoff has elapsed the attempt is pending: neutral, never a frozen or "in 0s" countdown.
		const head = !retry
			? "↻ retry"
			: retry.remainingDelayMs > 0
				? `↻ retry ${retry.attempt}/${retry.maxAttempts} in ${formatDuration(retry.remainingDelayMs)}`
				: `↻ retry ${retry.attempt}/${retry.maxAttempts} · awaiting attempt`;
		return { head, elapsed, tone: "dim" };
	}

	const quiet = input.warning ?? (input.staleMs > 0 && input.quietMs >= input.staleMs);
	if (quiet) {
		return {
			head: `◐ quiet ${formatDuration(input.quietMs)}`,
			age: "still running",
			step: summary === undefined ? undefined : `last: ${summary}`,
			tone: "warning",
		};
	}

	if (input.phase === "starting") {
		return { head: "○ starting", elapsed, tone: "dim" };
	}

	const head = `● ${summary ?? phaseWord(input.phase)}`;
	const age = input.fresh ? `active ${formatDuration(input.quietMs)} ago` : "as of last update";
	return { head, age, elapsed, tone: "dim" };
}

export function formatProgressLine(input: ProgressLineInput, width: number): ProgressLine {
	return fit(progressSegments(input), width);
}
