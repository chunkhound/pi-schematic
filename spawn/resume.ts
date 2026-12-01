/**
 * Resume decisions (D5, D6, D8). Every refusal is an isError result without a disposition tag that
 * names the child id and the required action; none of them reaches a model.
 */

import type { ExtensionAPI, ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { SchematicState } from "../state.js";
import { resolveSpawnModelRoute } from "../model-groups/router.js";
import type { ConstraintRegistry } from "../model-groups/constraints/registry.js";
import { isUsableModel } from "../model-groups/availability.js";
import { isThinkingLevel } from "../thinking-levels.js";
import { confirmResume, recordAcknowledgement } from "./ack.js";
import { neutralizeTagSyntax } from "./disposition.js";
import { createLedgerWriter, readLedger, settledOnAnyBranch, type ChildRecord } from "./ledger.js";
import { acquireChildLock, isChildLocked } from "./lock.js";
import { isMutant } from "./mutant.js";
import { describeAbort } from "./shared.js";
import { checkChildFile, isChildId, openChildSession, readChildSettled } from "./store.js";

export type ResumeDecision = { kind: "refuse"; text: string } | { kind: "needsAck"; record: ChildRecord } | { kind: "resume"; record: ChildRecord };

const FRESH_SPAWN = 'Spawn a fresh child with { "prompt": "..." } if the work is still needed.';

export function refuseText(childId: string, detail: string): string {
	// The id is caller-supplied text: it must not be able to forge a disposition tag in a refusal.
	return `Cannot resume child ${neutralizeTagSyntax(childId)}: ${detail}`;
}

function missingFileText(childId: string): string {
	return refuseText(childId, `its session file is missing. ${FRESH_SPAWN}`);
}

function notPersistedText(childId: string): string {
	return refuseText(childId, `this session is not persisted, so it has no resumable children. ${FRESH_SPAWN}`);
}

function ackRefusalText(childId: string): string {
	return refuseText(childId, `the user has not acknowledged it. The user must resolve the cause, then run /spawn-ack ${childId}. Do not retry.`);
}

/**
 * Decides whether `childId` may resume, given the active-branch record, the lock state and whether any branch of
 * the session settled the child for good (the child file is shared by all branches).
 */
export function decideResume(childId: string, record: ChildRecord | undefined, locked: boolean, settled?: "succeeded" | "terminal"): ResumeDecision {
	if (!isChildId(childId)) {
		return { kind: "refuse", text: refuseText(childId, `it is not a valid child id. ${FRESH_SPAWN}`) };
	}
	if (record === undefined) {
		return { kind: "refuse", text: refuseText(childId, `no child with this id was started by this session. ${FRESH_SPAWN}`) };
	}
	const { latest } = record;
	if ((latest.event === "succeeded" || settled === "succeeded") && !isMutant("M16")) {
		return {
			kind: "refuse",
			text: refuseText(childId, `it already completed. Use its earlier result, or ${FRESH_SPAWN.charAt(0).toLowerCase()}${FRESH_SPAWN.slice(1)}`),
		};
	}
	if ((latest.event === "failed" && latest.disposition === "terminal") || settled === "terminal") {
		return { kind: "refuse", text: refuseText(childId, `it ended terminally. ${FRESH_SPAWN}`) };
	}
	if (locked) {
		return { kind: "refuse", text: inProgressText(childId) };
	}
	if (latest.event === "failed" && latest.disposition === "remediationRequired" && !record.acknowledged) {
		return { kind: "needsAck", record };
	}
	return { kind: "resume", record };
}

function inProgressText(childId: string): string {
	return refuseText(childId, "it is in progress in another call. Wait for that call to finish; do not retry now.");
}

// ── Route restoration ──

interface RestoredRoute {
	model: NonNullable<ExtensionContext["model"]>;
	thinking: ModelThinkingLevel;
	warning?: string;
}

/**
 * The recorded model/thinking of a child session. An unavailable or unauthenticated recorded model falls
 * back to the parent's model with an explicit warning, never silently.
 */
function restoreRecordedRoute(
	ctx: ExtensionContext,
	recorded: ReturnType<SessionManager["buildSessionContext"]>,
	parentModel: Model<Api>,
	fallbackThinking: ModelThinkingLevel,
): RestoredRoute {
	const thinking = isThinkingLevel(recorded.thinkingLevel) ? recorded.thinkingLevel : fallbackThinking;
	if (recorded.model === null) {
		return { model: parentModel, thinking };
	}
	const found = ctx.modelRegistry.find(recorded.model.provider, recorded.model.modelId);
	if (isUsableModel(ctx.modelRegistry, found)) {
		return { model: found, thinking };
	}
	return {
		model: parentModel,
		thinking,
		warning: `Recorded model ${recorded.model.provider}/${recorded.model.modelId} is unavailable; resuming with the parent model ${parentModel.id}.`,
	};
}

// ── Preparation of a resume ──

export interface ResumeRequest {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	state: SchematicState;
	childId: string;
	/** Undefined for a non-persisted parent. */
	parentSessionDir: string | undefined;
	parentModel: Model<Api>;
	defaultThinking: ModelThinkingLevel;
	epochAtStart: number;
	signal: AbortSignal | undefined;
	/** Only read by the M7 mutant: a real resume ignores the group. */
	group: string | undefined;
	constraintRegistry: ConstraintRegistry;
	/** Receives the child's lock as soon as it is held, so the caller releases it on every exit. */
	onLock: (release: () => void) => void;
	notify: (level: "info" | "warning", text: string) => void;
	/** Whether the caller passed group, constraints or thinking, which a resume ignores. */
	ignoredOverrides: boolean;
}

export interface PreparedResume {
	childManager: SessionManager;
	model: NonNullable<ExtensionContext["model"]>;
	thinking: ModelThinkingLevel;
}

/**
 * Decides, locks, confirms, validates the child file and restores the recorded route of a resume. Refusals throw;
 * the lock is handed to `onLock` before anything can wait or fail, so the caller's finally always releases it.
 */
export async function prepareResume(request: ResumeRequest): Promise<PreparedResume> {
	const { pi, ctx, state, childId, parentSessionDir, parentModel, defaultThinking, signal } = request;
	const parentSessionManager = ctx.sessionManager;
	if (parentSessionDir === undefined) {
		throw new Error(notPersistedText(childId));
	}
	const decide = (locked: boolean): ResumeDecision =>
		decideResume(childId, readLedger(parentSessionManager).get(childId), locked, settledOnAnyBranch(parentSessionManager, childId));
	let decision = decide(isChildLocked(childId));
	if (decision.kind === "refuse") {
		throw new Error(decision.text);
	}
	// The lock follows the decision with no await in between and stays held through the confirmation popup,
	// so a concurrent resume of the same child is refused instead of acting on a stale decision.
	const release = acquireChildLock(childId);
	if (release === undefined) {
		throw new Error(inProgressText(childId));
	}
	request.onLock(release);
	if (decision.kind === "needsAck") {
		const answered = isMutant("M18") || (await confirmResume(ctx, decision.record, signal));
		// An abort or a session reset while the popup was open ends the call before anything is acknowledged.
		if (signal?.aborted === true) {
			throw new Error(describeAbort(signal.reason));
		}
		if (state.childSessionEpoch !== request.epochAtStart) {
			throw new Error(refuseText(childId, "the session was reset while it waited for confirmation. Nothing was acknowledged."));
		}
		if (!answered) {
			throw new Error(ackRefusalText(childId));
		}
		// The popup was open for as long as the user took: the ledger may have moved on meanwhile.
		decision = decide(false);
		if (decision.kind === "refuse") {
			throw new Error(decision.text);
		}
		if (decision.kind === "needsAck") {
			recordAcknowledgement(pi, ctx, decision.record);
		}
	}
	const checked = checkChildFile(parentSessionDir, decision.record.file, childId);
	// The child file outlives every branch and fork of the parent session: it can say "settled" when this branch's
	// ledger does not (a fork or /tree back to before the event).
	if (checked.ok) {
		const settled = readChildSettled(checked.file);
		const refused = settled === undefined ? undefined : decideResume(childId, decision.record, false, settled);
		if (refused?.kind === "refuse") {
			throw new Error(refused.text);
		}
	}
	// A child whose last event is still started/resumed was cut off by a crash: record how it failed. A missing
	// file keeps it resumeEligible (the restart report skips children without a file); a foreign file can never
	// belong to this child, so that is terminal and the restart report stops listing it.
	if (decision.record.latest.event === "started" || decision.record.latest.event === "resumed") {
		const foreign = !checked.ok && checked.reason === "outside";
		createLedgerWriter(pi, parentSessionManager).append({
			childId,
			file: decision.record.file,
			toolCallId: decision.record.latest.toolCallId,
			event: "failed",
			disposition: foreign ? "terminal" : "resumeEligible",
			reason: "interrupted: the session ended while the child was running",
		});
	}
	if (!checked.ok) {
		throw new Error(
			checked.reason === "missing"
				? missingFileText(childId)
				: refuseText(childId, `it does not belong to this session. Spawn a fresh child if the work is still needed.`),
		);
	}
	const childManager = openChildSession(parentSessionDir, checked.file, ctx.cwd);
	const restored =
		isMutant("M7") && request.group !== undefined
			? resolveSpawnModelRoute({
					requestedGroup: request.group,
					constraints: {},
					groups: state.modelGroups.groups,
					parentModel,
					parentThinking: defaultThinking,
					modelRegistry: ctx.modelRegistry,
					constraintRegistry: request.constraintRegistry,
				})
			: restoreRecordedRoute(ctx, childManager.buildSessionContext(), parentModel, defaultThinking);
	if ("warning" in restored && restored.warning !== undefined) {
		request.notify("warning", restored.warning);
	}
	if (request.ignoredOverrides) {
		request.notify("info", `Resume of child ${childId}: group, constraints and thinking are ignored: the recorded model and thinking are restored.`);
	}
	return { childManager, model: restored.model, thinking: restored.thinking };
}
