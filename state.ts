/**
 * Shared mutable state for the pi-schematic extension.
 *
 * Single source of truth that all modules read/write through.
 * Mutable by design — this is session-scoped imperative state.
 */

import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { ModelGroupsBootValidation, ResolvedModelGroup } from "./model-groups/types.js";
import type { FrontmatterEntry, FrontmatterIssue } from "./frontmatter-cache.js";
import type { NotebookTopicBoundaryHint } from "./notebook/topic.js";
import type { ToggleFeature } from "./toggle/feature.js";

/** A handoff accepted by the tool, kept until its turn_end boundary is confirmed or failed. */
export interface StagedHandoff {
	/** Written to the cut's and the successor's details; identifies the cut on the branch. */
	handoffId: string;
	toolCallId: string;
	nextInstruction: string;
	context: string;
	/** Deduplicated discard request, not yet filtered against the notebook. */
	discardPages: string[];
	/**
	 * Names of the pages the submitted boundary's discard drafts remove, set at
	 * turn_end. Completion counts a name discarded when the rebuilt notebook lacks it
	 * and warns about every name still present. Empty until the boundary is submitted.
	 */
	discardedPages: string[];
	phase: "staged" | "submitted" | "declined";
	/** Non-null exactly when phase is "declined". */
	declineReason: string | null;
}

/**
 * The sticky handoff contract: owed until the handoff tool is called, the request is reset,
 * or the watchdog exhausts its attempt budget. Surface copy splits it into "requested"
 * (not yet eligible) and "required" (ready to compact) — see `handoff/copy.ts`.
 */
export interface RequestedHandoff {
	/** True only after the current session has actually called the handoff tool. */
	toolCalled: boolean;
	/** Settled agent runs counted while the handoff is still owed. */
	enforcementAttempts: number;
	/** True once the context hook injected the eligible required-handoff nudge in the current run. */
	eligibleNudgeDelivered: boolean;
	/** Human `/handoff <direction>` instruction, or null when the model must supply one. */
	nextInstruction: string | null;
}

/** A freshly created handoff contract: not yet called, counted, or nudged. */
export function newRequestedHandoff(nextInstruction: string | null): RequestedHandoff {
	return { toolCalled: false, enforcementAttempts: 0, eligibleNudgeDelivered: false, nextInstruction };
}

export interface SchematicState {
	/** Compact notebook pages keyed by kebab-case name */
	notebookPages: Map<string, string>;

	/** Names of pages whose latest accepted write was clipped by the write-size cap. */
	clippedPages: Set<string>;

	/**
	 * Notebook generation counter. Sentinel 0 = no committed generation yet;
	 * 1 = first write; bumped on discard. See `notebook-generation` markers.
	 */
	epoch: number;

	/** Current semantic frame for topic-aware spawn vs handoff decisions. */
	activeNotebookTopic: string | null;

	/** Whether the current topic came from the human or the agent. */
	activeNotebookTopicSource: "human" | "agent" | null;

	/**
	 * Boundary cue consumed after a topic change. Human readonly boundaries remain
	 * queued while context usage is unavailable or below the handoff threshold so a
	 * later eligible context hook can promote them to the handoff bypass.
	 */
	pendingTopicBoundaryHint: NotebookTopicBoundaryHint | null;

	/** Last context usage percent from getContextUsage() */
	lastContextPercent: number | null;

	/** The handoff the tool accepted in the current turn, until its boundary is confirmed or failed. */
	stagedHandoff: StagedHandoff | null;

	/** Handoff calls in the current assistant message that must not run; value = refusal reason. */
	handoffRefusals: Map<string, string>;

	/** A handoff failed in the current run; further handoff calls are refused until the run settles or handoff state is invalidated. */
	handoffFailedInRun: boolean;

	/**
	 * High-water mark for discard epochs, derived from the branch by
	 * reconstruction (max valid observed page/generation epoch); see
	 * `reconstructNotebook` in notebook/rehydration.ts.
	 */
	discardEpochWatermark: number;

	/**
	 * Required handoff request that stays alive until a handoff cut is confirmed on
	 * the branch, is explicitly reset, or ages out via watchdog enforcement.
	 */
	pendingRequestedHandoff: RequestedHandoff | null;

	/** Boot-time Model Groups validation snapshot used by /model-groups. */
	modelGroups: {
		groups: ResolvedModelGroup[];
		validation: ModelGroupsBootValidation | null;
	};

	/**
	 * Published child agent sessions keyed by toolCallId.
	 * Lifecycle: executeSpawn publishes → renderSpawnResult claims via get+delete.
	 * This is only the render delivery queue, not the full live-session registry.
	 */
	childSessions: Map<string, AgentSession>;

	/**
	 * All live child agent sessions keyed by toolCallId, including claimed ones.
	 * Reset/teardown aborts this registry so claimed children cannot outlive /new or UI disposal.
	 * Completed children remove themselves from this registry before returning.
	 *
	 * INVARIANT: This Map is never replaced — only cleared via .clear().
	 * Spawn renderer ownership checks read this registry after attach, so its
	 * identity must stay stable across resets, completion cleanup, and disposal.
	 */
	liveChildSessions: Map<string, AgentSession>;

	/**
	 * Generation counter for child-session ownership.
	 * Increment on /new so stale child updates/results cannot touch fresh state.
	 */
	childSessionEpoch: number;

	/** One abort promise per child session, shared by signal and reset cleanup. WeakMap entries are GC'd with the session; no manual clear needed. */
	childAbortPromises: WeakMap<AgentSession, Promise<void>>;

	/** Whether readonly mode is active — write/edit/powershell blocked; handoff needs explicit /handoff or a human topic boundary; bash writes limited to temp. */
	readonlyEnabled: boolean;

	/** Whether solo mode is active — spawn blocked at call time; work continues in this session. */
	soloEnabled: boolean;

	/** Toggle ids with a one-shot nudge owed via the context hook; spent in registration order, then cleared. */
	toggleNudgesPending: Set<string>;

	/**
	 * Toggle ids to re-arm into `toggleNudgesPending` when the run settles. Set when a
	 * handoff that lost its successor aborts the run at turn_start: the aborted turn
	 * still runs the context hook, which spends the nudge on a request never sent.
	 */
	toggleNudgesRearmAtSettle: Set<string>;

	/** Whether an invalid toggle setting was already warned about this session (warn once). */
	settingsWarned: boolean;

	/** Session-owned frontmatter cache for loaded skills. */
	frontmatterSkillCache: Map<string, FrontmatterEntry>;

	/** Session-owned frontmatter cache for resolved prompt commands. */
	frontmatterPromptCache: Map<string, FrontmatterEntry>;

	/** Frontmatter issues keyed by skill name. */
	frontmatterSkillIssues: Map<string, FrontmatterIssue>;

	/** Frontmatter issues keyed by prompt command name. */
	frontmatterPromptIssues: Map<string, FrontmatterIssue>;

	/**
	 * FIFO slash-command intents extracted from queued user inputs, deferred to
	 * before_agent_start where the frontmatter cache is populated.
	 * Empty = no pending toggle.
	 *
	 * `type` preserves `/skill:name` vs generic `/name` so lookup can target the
	 * correct toggle source without conflating skills and prompt templates.
	 * The toggle feature is resolved at consume time from the frontmatter keys.
	 * Enqueued in `input`; the first `before_agent_start` drains the whole queue,
	 * first non-null intent per feature wins. Cleared on session reset.
	 */
	pendingToggleCommands: { type: "skill" | "command"; name: string }[];

	/**
	 * Last context-percentage band at which the watchdog nudge was delivered.
	 * null = never delivered. Bands: null (<30), 0 (30-49), 1 (50-69), 2 (70+).
	 * Used to throttle nudges — only nudge when crossing into a higher band.
	 */
	lastWatchdogBand: number | null;

	/**
	 * Bash calls tool_call sandboxed, removed on their tool_result. An id whose
	 * result never arrives lasts until the next session_start clears the set.
	 */
	sandboxedBashCallIds: Set<string>;
}

/** Create a fresh state instance. Call reset() on /new. */
export function createState(): SchematicState {
	const childSessions = new Map<string, AgentSession>();
	const liveChildSessions = new Map<string, AgentSession>();
	const frontmatterSkillCache = new Map<string, FrontmatterEntry>();
	const frontmatterPromptCache = new Map<string, FrontmatterEntry>();
	const frontmatterSkillIssues = new Map<string, FrontmatterIssue>();
	const frontmatterPromptIssues = new Map<string, FrontmatterIssue>();
	const state: SchematicState = {
		notebookPages: new Map(),
		clippedPages: new Set(),
		epoch: 0,
		activeNotebookTopic: null,
		activeNotebookTopicSource: null,
		pendingTopicBoundaryHint: null,
		lastContextPercent: null,
		stagedHandoff: null,
		handoffRefusals: new Map(),
		handoffFailedInRun: false,
		discardEpochWatermark: 0,
		pendingRequestedHandoff: null,
		modelGroups: { groups: [], validation: null },
		childSessions,
		liveChildSessions,
		childSessionEpoch: 0,
		childAbortPromises: new WeakMap(),
		readonlyEnabled: false,
		soloEnabled: false,
		toggleNudgesPending: new Set(),
		toggleNudgesRearmAtSettle: new Set(),
		settingsWarned: false,
		frontmatterSkillCache,
		frontmatterPromptCache,
		frontmatterSkillIssues,
		frontmatterPromptIssues,
		pendingToggleCommands: [],
		lastWatchdogBand: null,
		sandboxedBashCallIds: new Set(),
	};
	// Prevent replacement — spawn lifecycle code and renderer ownership checks
	// depend on stable map identity. Only .clear() and .delete() are valid —
	// assigning a new Map would silently break child-session invalidation.
	Object.defineProperty(state, "childSessions", {
		get: () => childSessions,
		set: () => {
			throw new Error("childSessions cannot be replaced — use .clear() instead");
		},
		enumerable: true,
		configurable: false,
	});
	Object.defineProperty(state, "liveChildSessions", {
		get: () => liveChildSessions,
		set: () => {
			throw new Error("liveChildSessions cannot be replaced — use .clear() instead");
		},
		enumerable: true,
		configurable: false,
	});
	return state;
}

/** Reset all state. Used on /new or session reset. Toggle features default to their `defaultEnabled`. */
export function resetState(state: SchematicState, features: readonly ToggleFeature[]): void {
	state.childSessionEpoch++;
	state.notebookPages.clear();
	state.clippedPages.clear();
	state.epoch = 0; // sentinel: 0 = not yet initialized; set to 1 on first write
	// /new abandons the previous session tree; the watermark dies with it. A
	// fresh session has no staged epochs, so derivation on its empty branch is 0.
	state.discardEpochWatermark = 0;
	state.activeNotebookTopic = null;
	state.activeNotebookTopicSource = null;
	state.lastContextPercent = null;
	invalidateHandoffState(state);
	state.modelGroups.groups = [];
	state.modelGroups.validation = null;
	for (const feature of features) {
		feature.setEnabled(state, feature.defaultEnabled);
	}
	state.toggleNudgesPending.clear();
	state.settingsWarned = false;
	state.frontmatterSkillCache.clear();
	state.frontmatterPromptCache.clear();
	state.frontmatterSkillIssues.clear();
	state.frontmatterPromptIssues.clear();
	state.pendingToggleCommands.length = 0;
	state.sandboxedBashCallIds.clear();
	abortAndClearChildSessions(state);
}

/** Invalidate handoff work that belongs to a previous session-tree branch. */
export function invalidateHandoffState(state: SchematicState): void {
	state.stagedHandoff = null;
	state.handoffRefusals.clear();
	state.handoffFailedInRun = false;
	state.toggleNudgesRearmAtSettle.clear();
	// The discard watermark is deliberately NOT reset here. A branch change is
	// immediately followed by reconstruction, which derives the watermark from
	// the newly active branch (staged survivor epochs included). Resetting early
	// would let a discard reuse a staged epoch and resurrect uncommitted entries.
	state.pendingRequestedHandoff = null;
	state.pendingTopicBoundaryHint = null;
	state.lastWatchdogBand = null;
}

/** Return the session's single shared abort operation, starting it if necessary. */
export function abortChildSession(state: SchematicState, session: AgentSession): Promise<void> {
	const existing = state.childAbortPromises.get(session);
	if (existing) {
		return existing;
	}

	let resolve!: () => void;
	let reject!: (error: unknown) => void;
	const abortPromise = new Promise<void>((ok, fail) => {
		resolve = ok;
		reject = fail;
	});
	state.childAbortPromises.set(session, abortPromise);
	try {
		Promise.resolve(session.abort()).then(resolve, reject);
	} catch (error) {
		reject(error);
	}
	return abortPromise;
}

/** Abort all active child sessions and clear both registries. Called on /new (session reset). */
export function abortAndClearChildSessions(state: SchematicState): void {
	const sessions = new Set([...state.childSessions.values(), ...state.liveChildSessions.values()]);
	state.childSessions.clear();
	state.liveChildSessions.clear();
	for (const session of sessions) {
		void abortChildSession(state, session).catch(() => {
			/* Reset proceeds regardless. The spawn running this child reports a failure of this shared abort at its next reset check; while the child's prompt runs, that check waits until session.prompt settles, so an abort that fails and leaves the prompt running stays unreported until then unless the tool signal aborts. */
		});
	}
}
