/**
 * Watchdog: primacy-zone reminder plus sticky enforcement for required handoff.
 *
 * Exposes nudge text generation and marks when the eligible required-handoff
 * nudge is sent. `agent_end` records the latest context usage; `agent_settled`
 * enforces the required-handoff budget for runs that sent that nudge.
 * Actual reminder injection happens in the `context` hook so it can appear
 * before every LLM call in the same agent run.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RequestedHandoff, SchematicState } from "./state.js";
import type { NotebookTopicBoundaryHint } from "./notebook/topic.js";
import { normalizeContextPercent } from "./handoff/eligibility.js";
import { READONLY_HANDOFF_RETRY_ADVICE, buildReadonlyHandoffWaitNotice, buildReadonlyRequestedHandoffContinuation } from "./notifications.js";
import { STATUS_KEY_HANDOFF } from "./tui.js";
import { emitFacts, emitPublic, eventSessionId, type SessionSource } from "./events.js";
import { requestTerminalFact } from "./handoff/events.js";

/** Max settled runs in which the eligible handoff nudge was sent before a
 * required handoff auto-clears. 5 gives the model several response
 * cycles to supply the instruction and context. */
export const MAX_HANDOFF_ATTEMPTS = 5;

/** Whether the settle of the current run counts it against the enforcement budget. */
function settleCountsAttempt(request: RequestedHandoff): boolean {
	return !request.toolCalled && request.eligibleNudgeDelivered;
}

/** Whether the settle of the current run counts the attempt that exhausts the budget. */
export function settleExhaustsHandoffBudget(request: RequestedHandoff): boolean {
	return settleCountsAttempt(request) && request.enforcementAttempts + 1 >= MAX_HANDOFF_ATTEMPTS;
}

type NudgeState = Pick<SchematicState, "activeNotebookTopic" | "pendingTopicBoundaryHint" | "readonlyEnabled" | "pendingRequestedHandoff">;

function buildRequestedHandoffNudge(state: NudgeState, requestedHandoff: RequestedHandoff, eligible: boolean): string {
	if (!eligible) {
		const readonlyWait = state.readonlyEnabled ? buildReadonlyHandoffWaitNotice() : "";
		return "A handoff is requested, but context is not yet ready for compaction. Continue working and retry handoff later." + readonlyWait;
	}
	const handoffArguments = requestedHandoff.nextInstruction === null ? "the next instruction and the remaining context" : "only the remaining context";
	const readonlyContinuation = state.readonlyEnabled ? buildReadonlyRequestedHandoffContinuation() : "The successor receives the instruction verbatim.";
	return `A real handoff is required in this session now.
Do not perform the new instruction here — this context is discarded at compaction.
Save durable findings to the notebook if needed, then call handoff with ${handoffArguments}.
${readonlyContinuation}`;
}

function buildHandoffCancellationNotice(readonly: boolean): string {
	const retryAdvice = readonly ? READONLY_HANDOFF_RETRY_ADVICE : "Use /handoff <direction> again to retry.";
	return `Required handoff cancelled after ${MAX_HANDOFF_ATTEMPTS} attempts without completion. ${retryAdvice}`;
}

function buildBoundaryNudge(boundary: NotebookTopicBoundaryHint, eligible: boolean): string {
	const action = eligible
		? "Prefer a deliberate handoff before continuing under the new topic: save durable findings to the notebook, then call handoff with the next instruction and the remaining context."
		: "Continue working until context is ready for handoff; this boundary remains advisory for now.";
	return `Notebook topic changed from ${boundary.from} to ${boundary.to}.
Treat this as a strong task-boundary signal. ${action}
Only continue inline if this was merely a rename rather than a real pivot.`;
}

function buildDefaultNudge(pct: number | null, topic: string | null, eligible: boolean): string {
	const contextLead =
		pct === null
			? "Topic-aware context reminder."
			: pct >= 70
				? `Context at ${pct}% — topic discipline is urgent.`
				: pct >= 50
					? `Context at ${pct}% — topic discipline matters now.`
					: `Context at ${pct}% — choose your next step by topic fit.`;
	const pivotAdvice = eligible ? "prefer a deliberate handoff" : "continue working until handoff is available";

	if (topic !== null && topic !== "") {
		const urgency =
			pct !== null && pct >= 70
				? `If the work no longer fits this topic, ${pivotAdvice}. If it still fits and only a focused noisy branch is needed, spawn it instead of polluting the parent context.`
				: `If the current work still fits this topic, prefer spawn for isolated noisy subtasks. If it no longer fits, ${pivotAdvice} instead of dragging stale context forward.`;
		return `${contextLead}
Active notebook topic: ${topic}.
Use the topic as the current semantic frame. ${urgency}
Save durable findings to the notebook before handoff.`;
	}

	const noTopicUrgency =
		pct !== null && pct >= 70
			? eligible
				? "Assign a fresh topic in the next clean context after handoff."
				: "Assign a fresh topic now; continue working until handoff is available."
			: `Assign a short stable topic soon. If the work stays within that topic, prefer spawn for noisy subtasks. If the work shifts beyond it, ${pivotAdvice}.`;
	return `${contextLead}
No active notebook topic is set. ${noTopicUrgency}`;
}

type NudgeKind = "default" | "topic_boundary" | "requested_handoff";

/** Pick the watchdog message; `nudgedHandoff` is the request an eligible required-handoff nudge is for. */
function selectNudge(state: NudgeState, percent: number | null, eligible: boolean): { text: string; kind: NudgeKind; nudgedHandoff: RequestedHandoff | null } {
	const pct = percent === null ? null : Math.round(percent);
	const requestedHandoff = state.pendingRequestedHandoff;
	if (requestedHandoff) {
		return {
			text: buildRequestedHandoffNudge(state, requestedHandoff, eligible),
			kind: "requested_handoff",
			nudgedHandoff: eligible ? requestedHandoff : null,
		};
	}
	if (state.pendingTopicBoundaryHint) {
		return { text: buildBoundaryNudge(state.pendingTopicBoundaryHint, eligible), kind: "topic_boundary", nudgedHandoff: null };
	}
	return { text: buildDefaultNudge(pct, state.activeNotebookTopic, eligible), kind: "default", nudgedHandoff: null };
}

/** Build a watchdog message using the caller's current handoff eligibility. */
export function buildNudge(state: NudgeState, percent: number | null, eligible: boolean): string {
	return selectNudge(state, percent, eligible).text;
}

/** A selected nudge, with the public `schematic:watchdog` fact of its injection. */
interface RecordedNudge {
	text: string;
	/** Emit the injected nudge's public fact; call once the context hook has applied its state changes. */
	emitInjected(): void;
}

/**
 * Build the watchdog message the context hook sends. When it is the eligible
 * required-handoff nudge, mark it sent so `agent_settled` counts this run.
 */
export function buildAndRecordNudge(state: SchematicState, ctx: SessionSource, percent: number | null, eligible: boolean): RecordedNudge {
	const { text, kind, nudgedHandoff } = selectNudge(state, percent, eligible);
	if (nudgedHandoff) {
		nudgedHandoff.eligibleNudgeDelivered = true;
	}
	const fact = {
		sessionId: eventSessionId(ctx),
		contextPercent: percent,
		topicSet: state.activeNotebookTopic !== null,
		readonly: state.readonlyEnabled,
	};
	return {
		text,
		emitInjected: () => {
			if (kind !== "requested_handoff") {
				emitPublic(state, "schematic:watchdog", { ...fact, kind, handoffRequiredNow: false, eligible });
			} else if (nudgedHandoff !== null) {
				// The hand-off-now nudge: it marks this run, which the settle counts (settleCountsAttempt).
				emitPublic(state, "schematic:watchdog", { ...fact, kind, handoffRequiredNow: true, eligible: true });
			} else {
				emitPublic(state, "schematic:watchdog", { ...fact, kind, handoffRequiredNow: false, eligible: false });
			}
		},
	};
}

/**
 * Registers the `agent_end` usage recorder and the `agent_settled` handoff enforcer.
 *
 * Must be called from the extension factory in index.ts after state creation.
 */
export function registerWatchdog(pi: ExtensionAPI, state: SchematicState): void {
	pi.on("agent_end", (_event: unknown, ctx: ExtensionContext) => {
		// ── Context usage ───────────────────────────────────────────
		// Null or malformed usage — right after compaction or when the host cannot
		// provide a real percentage — is recorded as null, never as an invalid value.
		state.lastContextPercent = normalizeContextPercent(ctx.getContextUsage()?.percent);
	});

	pi.on("agent_settled", (_event: unknown, ctx: ExtensionContext) => {
		// ── Enforcement counter: cap nudged runs of an unanswered handoff ──
		// pendingRequestedHandoff is the sticky "user still expects a real
		// handoff" contract. It survives normal turns and even a failed handoff
		// cut; only a successful handoff completion, reset, or
		// exhausted enforcement attempts should clear it. A run counts only when
		// the context hook sent the hand-off-now nudge; the flag is per run.
		const requestedHandoff = state.pendingRequestedHandoff;
		if (!requestedHandoff) {
			return;
		}
		const counts = settleCountsAttempt(requestedHandoff);
		const exhausted = settleExhaustsHandoffBudget(requestedHandoff);
		requestedHandoff.eligibleNudgeDelivered = false;
		if (counts) {
			requestedHandoff.enforcementAttempts += 1;
		}
		if (exhausted) {
			const notice = buildHandoffCancellationNotice(state.readonlyEnabled);
			// Budget evidence is not a fresh eligibility sample: eligible stays null.
			const cancelled = requestTerminalFact(state, requestedHandoff, { action: "cancelled" });
			state.pendingRequestedHandoff = null;
			try {
				if (ctx.hasUI) {
					ctx.ui.setStatus(STATUS_KEY_HANDOFF, undefined);
					ctx.ui.notify(notice, "warning");
				}
			} finally {
				emitFacts([cancelled]);
			}
		}
	});
}
