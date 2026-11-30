/**
 * Public `schematic:handoff` and `schematic:handoff_request` facts (contract pi-events/v1,
 * issue #119). The authoritative sites (handoff/tool.ts, handoff/boundary.ts, handoff/command.ts,
 * readonly-boundary.ts, watchdog.ts and index.ts) call these at their decision points; payloads are
 * built here from explicit allowlisted fields only, never from instructions, context, page names or
 * error text.
 *
 * Lifecycle identity (request ID, start clock, originating session, trigger) lives in process-memory
 * side records in state.ts, never on the persisted or tested state shapes. Terminal builders are
 * idempotent: each lifecycle yields at most one terminal fact however often settlement runs.
 */

import type { HandoffFailReason, HandoffOrigin, HandoffRefuseReason } from "../event-types.js";
import {
	NO_FACT,
	captureLifecycleContext,
	elapsedMs,
	emitPublic,
	eventSessionId,
	newPublicEventId,
	publicFact,
	utf8Bytes,
	type PublicFact,
	type SessionSource,
} from "../events.js";
import {
	newRequestedHandoff,
	recordStagedHandoff,
	requestedHandoffRecord,
	stagedHandoffRecord,
	type RequestedHandoff,
	type SchematicState,
	type StagedHandoff,
} from "../state.js";

/** Trigger and instruction source of a handoff call, from the request pending at that moment. */
type HandoffCallOrigin = HandoffOrigin;

function handoffCallOrigin(state: SchematicState): HandoffCallOrigin {
	const request = state.pendingRequestedHandoff;
	// A human `/handoff <direction>` supplies the instruction (handoff/tool.ts resolveHandoffRequest).
	return request === null
		? { trigger: "model", instructionSource: "model" }
		: { trigger: "requested", instructionSource: request.nextInstruction !== null ? "human" : "model" };
}

/** The origin plus `enforcementAttempts`, present exactly when a required request is pending (staged and rejected). */
function originWithAttempts(state: SchematicState, origin: HandoffCallOrigin = handoffCallOrigin(state)) {
	const request = state.pendingRequestedHandoff;
	return origin.trigger === "requested" && request !== null
		? { ...origin, enforcementAttempts: request.enforcementAttempts }
		: { trigger: "model" as const, instructionSource: "model" as const };
}

/** A handoff call blocked before the tool ran. */
export function emitHandoffRefused(state: SchematicState, ctx: SessionSource, toolCallId: string, refuseReason: HandoffRefuseReason): void {
	emitPublic(state, "schematic:handoff", {
		sessionId: eventSessionId(ctx),
		phase: "refused",
		toolCallId,
		handoffId: null,
		...handoffCallOrigin(state),
		readonly: state.readonlyEnabled,
		refuseReason,
	});
}

/** The usage metrics of one handoff validation sample (contract §3.1). */
export interface HandoffUsageSample {
	contextTokens: number | null;
	contextPercent: number | null;
}

/** Why the tool rejected a handoff call, with the usage sample its validation read (contract §3.1). */
export type HandoffRejection =
	| { rejectReason: "already_staged" }
	| { rejectReason: "empty_instruction"; usage: HandoffUsageSample }
	| { rejectReason: "usage_unavailable"; usage: HandoffUsageSample & { contextTokens: null } }
	| { rejectReason: "below_threshold"; usage: HandoffUsageSample & { contextTokens: number } };

/** A handoff call the tool rejected; `already_staged` is decided before the usage read and carries no usage. */
export function emitHandoffRejected(state: SchematicState, ctx: SessionSource, toolCallId: string, rejection: HandoffRejection): void {
	const common = {
		sessionId: eventSessionId(ctx),
		phase: "rejected" as const,
		toolCallId,
		handoffId: null,
		...originWithAttempts(state),
		readonly: state.readonlyEnabled,
	};
	switch (rejection.rejectReason) {
		case "already_staged":
			emitPublic(state, "schematic:handoff", { ...common, rejectReason: rejection.rejectReason });
			return;
		case "empty_instruction":
			emitPublic(state, "schematic:handoff", { ...common, rejectReason: rejection.rejectReason, ...rejection.usage });
			return;
		case "usage_unavailable":
			emitPublic(state, "schematic:handoff", { ...common, rejectReason: rejection.rejectReason, ...rejection.usage });
			return;
		case "below_threshold":
			emitPublic(state, "schematic:handoff", { ...common, rejectReason: rejection.rejectReason, ...rejection.usage });
			return;
	}
}

/**
 * Open the public lifecycle of a just-staged handoff and emit `staged`. Call after the staged
 * handoff and the request's `toolCalled` flag are assigned.
 */
export function emitHandoffStaged(
	state: SchematicState,
	ctx: SessionSource,
	staged: StagedHandoff,
	origin: HandoffCallOrigin,
	usage: HandoffUsageSample & { contextTokens: number },
): void {
	const lifecycle = captureLifecycleContext(ctx);
	recordStagedHandoff(staged, { lifecycle, origin, declineKind: null, settled: false });
	emitPublic(state, "schematic:handoff", {
		sessionId: lifecycle.sessionId,
		phase: "staged",
		toolCallId: staged.toolCallId,
		handoffId: staged.handoffId,
		...originWithAttempts(state, origin),
		readonly: state.readonlyEnabled,
		contextTokens: usage.contextTokens,
		contextPercent: usage.contextPercent,
		instructionBytes: utf8Bytes(staged.nextInstruction),
		contextBytes: utf8Bytes(staged.context),
		discardRequested: staged.discardPages.length,
		notebookPages: state.notebookPages.size,
		topicSet: state.activeNotebookTopic !== null,
	});
}

/** The origin of the call that staged `state`'s handoff; read it before staging. */
export function stagingOrigin(state: SchematicState): HandoffCallOrigin {
	return handoffCallOrigin(state);
}

/** Record the typed reason `turn_end` declined the staged handoff's cut for. */
export function recordHandoffDecline(staged: StagedHandoff, kind: Exclude<HandoffFailReason, "successor_not_persisted">): void {
	const record = stagedHandoffRecord(staged);
	if (record !== undefined) {
		record.declineKind = kind;
	}
}

/** The typed decline reason recorded for `staged`, if any. */
export function handoffDeclineKind(staged: StagedHandoff): Exclude<HandoffFailReason, "successor_not_persisted"> | null {
	return stagedHandoffRecord(staged)?.declineKind ?? null;
}

type HandoffTerminal =
	| { phase: "completed"; successorRan: boolean; pagesKept: number; pagesDiscarded: number; discardNotPersisted: number }
	| { phase: "failed"; failReason: "successor_not_persisted" }
	| { phase: "failed"; failReason: Exclude<HandoffFailReason, "successor_not_persisted">; requestStillPending: boolean }
	| { phase: "abandoned"; abandonCause: "tree" | "new" };

/**
 * Capture the single terminal fact of `staged` now (duration ends here) and mark its lifecycle
 * settled; a later call for the same handoff, or one the tool did not stage, yields `NO_FACT`.
 */
export function handoffTerminalFact(state: SchematicState, staged: StagedHandoff, terminal: HandoffTerminal): PublicFact {
	const record = stagedHandoffRecord(staged);
	if (record === undefined || record.settled) {
		return NO_FACT;
	}
	record.settled = true;
	const common = {
		sessionId: record.lifecycle.sessionId,
		toolCallId: staged.toolCallId,
		handoffId: staged.handoffId,
		...record.origin,
		readonly: state.readonlyEnabled,
		durationMs: elapsedMs(record.lifecycle),
	};
	switch (terminal.phase) {
		case "completed":
			return publicFact(state, "schematic:handoff", { ...common, ...terminal });
		case "abandoned":
			return publicFact(state, "schematic:handoff", { ...common, ...terminal });
		case "failed":
			return terminal.failReason === "successor_not_persisted"
				? publicFact(state, "schematic:handoff", { ...common, phase: "failed", failReason: terminal.failReason, contextCut: true, requestStillPending: false })
				: publicFact(state, "schematic:handoff", {
						...common,
						phase: "failed",
						failReason: terminal.failReason,
						contextCut: false,
						requestStillPending: terminal.requestStillPending,
					});
	}
}

// ── Required handoff requests ─────────────────────────────────────────

/**
 * A fresh required handoff request with public-event identity: a new request ID, the originating
 * session and the request's start clock. Process memory only; nothing is persisted.
 */
export function createRequestedHandoff(
	ctx: SessionSource,
	nextInstruction: string | null,
	source: "command" | "topic_boundary",
	maxAttempts: number,
): RequestedHandoff {
	return newRequestedHandoff(nextInstruction, { requestId: newPublicEventId(), source, lifecycle: captureLifecycleContext(ctx), maxAttempts });
}

/** The start fact (`requested` / `promoted`) of a request `createRequestedHandoff` made. */
export function requestStartFact(state: SchematicState, request: RequestedHandoff, eligible: boolean | null): PublicFact {
	const record = requestedHandoffRecord(request);
	if (record === undefined) {
		return NO_FACT;
	}
	const common = {
		sessionId: record.lifecycle.sessionId,
		requestId: record.requestId,
		eligible,
		enforcementAttempts: request.enforcementAttempts,
		maxAttempts: record.maxAttempts,
		readonly: state.readonlyEnabled,
	};
	return record.source === "command"
		? publicFact(state, "schematic:handoff_request", { ...common, action: "requested", source: "command", instructionSource: "human" })
		: publicFact(state, "schematic:handoff_request", { ...common, action: "promoted", source: "topic_boundary", instructionSource: "model" });
}

type RequestTerminal =
	| { action: "fulfilled"; handoffId: string }
	| { action: "cancelled" }
	| { action: "cleared"; clearCause: "tree" | "new" | "replaced" }
	| { action: "cleared"; clearCause: "successor_not_persisted"; handoffId: string };

/**
 * Capture the single terminal fact of `request` now, with its counters at this moment (call
 * before a reset erases them), and mark it settled. `eligible` is a usage sample this decision
 * already obtained, else null. A request without public identity, or one already settled, yields
 * `NO_FACT`.
 */
export function requestTerminalFact(
	state: SchematicState,
	request: RequestedHandoff | null,
	terminal: RequestTerminal,
	eligible: boolean | null = null,
): PublicFact {
	const record = request === null ? undefined : requestedHandoffRecord(request);
	if (request === null || record === undefined || record.settled) {
		return NO_FACT;
	}
	record.settled = true;
	const common = {
		sessionId: record.lifecycle.sessionId,
		requestId: record.requestId,
		eligible,
		enforcementAttempts: request.enforcementAttempts,
		maxAttempts: record.maxAttempts,
		readonly: state.readonlyEnabled,
		durationMs: elapsedMs(record.lifecycle),
	};
	const origin =
		record.source === "command"
			? { source: "command" as const, instructionSource: "human" as const }
			: { source: "topic_boundary" as const, instructionSource: "model" as const };
	return publicFact(state, "schematic:handoff_request", { ...common, ...origin, ...terminal });
}

/**
 * The reset terminals of a `/tree` or `/new` transition, in contract §5 order: the staged handoff's
 * `abandoned`, then the pending request's `cleared`. Call before the reset clears them.
 */
export function handoffResetFacts(state: SchematicState, cause: "tree" | "new"): PublicFact[] {
	const staged = state.stagedHandoff;
	return [
		staged === null ? NO_FACT : handoffTerminalFact(state, staged, { phase: "abandoned", abandonCause: cause }),
		requestTerminalFact(state, state.pendingRequestedHandoff, { action: "cleared", clearCause: cause }),
	];
}
