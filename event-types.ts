/**
 * Public payload types of pi-schematic's `schematic:*` lifecycle events, contract `pi-events/v1`.
 *
 * Type-only consumer surface: `import type { SchematicEventMap } from "@chunkhound/pi-schematic/events"`.
 * The normative contract is docs/contracts/pi-events-v1.md with the JSON Schemas under
 * contracts/pi-events/v1/schemas/; these types mirror the strict producer shapes there. Readers
 * should accept optional fields a later v1 adds (see the contract's versioning rules).
 *
 * This module declares types only: no runtime values and no imports, so a consumer's compiler
 * checks it without pi-schematic's runtime dependencies.
 *
 * Amendments A1–A6 to issue #119 are pending upstream acceptance; the fields they change are
 * marked "A1".."A6" below.
 */

/** Contract version every payload carries as `v`. */
export type SchematicEventVersion = 1;

/** Fields every payload carries. */
export interface SchematicEventBase {
	v: SchematicEventVersion;
	/** Integer epoch milliseconds at emission. */
	ts: number;
	/** The emitting (parent) session; null when unavailable. Late facts keep their originating session. */
	sessionId: string | null;
}

/** Thinking levels as pi names them. */
export type SchematicThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Who caused a notebook or readonly-guard fact: `spawnId` is null for the parent and the spawn tool call ID for a child. */
export type SchematicOrigin = { origin: "parent"; spawnId: null } | { origin: "child"; spawnId: string };

// ── schematic:handoff ─────────────────────────────────────────────────

export type HandoffRefuseReason = "not_alone" | "extra_call" | "failed_in_run" | "readonly_blocked";
export type HandoffRejectReason = "already_staged" | "empty_instruction" | "usage_unavailable" | "below_threshold";
export type HandoffFailReason = "aborted" | "turn_failed" | "result_missing" | "no_boundary" | "not_persisted" | "successor_not_persisted";

interface HandoffEventCommon extends SchematicEventBase {
	toolCallId: string;
	trigger: "model" | "requested";
	instructionSource: "human" | "model";
	readonly: boolean;
}

export interface HandoffRefusedEvent extends HandoffEventCommon {
	phase: "refused";
	handoffId: null;
	refuseReason: HandoffRefuseReason;
}

/** Rejected before the usage read: no usage fields. */
export interface HandoffRejectedAlreadyStagedEvent extends HandoffEventCommon {
	phase: "rejected";
	handoffId: null;
	rejectReason: "already_staged";
	/** Present only when a required handoff request was pending. */
	enforcementAttempts?: number;
}

/** Rejected after the usage read: the usage fields of that sample (`contextTokens` is the exact or estimated value, null when unavailable). */
export type HandoffRejectedAfterUsageEvent = HandoffEventCommon & {
	phase: "rejected";
	handoffId: null;
	contextPercent: number | null;
	/** Present only when a required handoff request was pending. */
	enforcementAttempts?: number;
} & (
		| { rejectReason: "empty_instruction"; contextTokens: number | null }
		| { rejectReason: "usage_unavailable"; contextTokens: null }
		| { rejectReason: "below_threshold"; contextTokens: number }
	);

export interface HandoffStagedEvent extends HandoffEventCommon {
	phase: "staged";
	handoffId: string;
	contextTokens: number;
	contextPercent: number | null;
	enforcementAttempts?: number;
	/** UTF-8 bytes of the resolved trimmed instruction. */
	instructionBytes: number;
	/** UTF-8 bytes of the resolved context, 0 when absent. */
	contextBytes: number;
	discardRequested: number;
	notebookPages: number;
	topicSet: boolean;
}

export interface HandoffCompletedEvent extends HandoffEventCommon {
	phase: "completed";
	handoffId: string;
	successorRan: boolean;
	pagesKept: number;
	pagesDiscarded: number;
	discardNotPersisted: number;
	durationMs: number;
}

export type HandoffFailedEvent = HandoffEventCommon & {
	phase: "failed";
	handoffId: string;
	durationMs: number;
} & (
		| { failReason: "successor_not_persisted"; contextCut: true; requestStillPending: false }
		| { failReason: Exclude<HandoffFailReason, "successor_not_persisted">; contextCut: false; requestStillPending: boolean }
	);

export interface HandoffAbandonedEvent extends HandoffEventCommon {
	phase: "abandoned";
	handoffId: string;
	abandonCause: "tree" | "new";
	durationMs: number;
}

export type HandoffEvent =
	| HandoffRefusedEvent
	| HandoffRejectedAlreadyStagedEvent
	| HandoffRejectedAfterUsageEvent
	| HandoffStagedEvent
	| HandoffCompletedEvent
	| HandoffFailedEvent
	| HandoffAbandonedEvent;

// ── schematic:handoff_request ─────────────────────────────────────────

/** A1: why a request was cleared; `replaced` and `successor_not_persisted` are amendments. */
export type HandoffRequestClearCause = "tree" | "new" | "replaced" | "successor_not_persisted";

type HandoffRequestOrigin = { source: "command"; instructionSource: "human" } | { source: "topic_boundary"; instructionSource: "model" };

type HandoffRequestCommon = SchematicEventBase & {
	/** A1: opaque process-memory ID of this request, fresh per request. */
	requestId: string;
	/** A5: null when no usage sample was already obtained for this decision. */
	eligible: boolean | null;
	enforcementAttempts: number;
	maxAttempts: number;
	readonly: boolean;
};

export type HandoffRequestEvent = HandoffRequestCommon &
	(
		| ({ action: "requested" } & Extract<HandoffRequestOrigin, { source: "command" }>)
		| ({ action: "promoted" } & Extract<HandoffRequestOrigin, { source: "topic_boundary" }>)
		| ({ action: "fulfilled"; handoffId: string; durationMs: number } & HandoffRequestOrigin)
		| ({ action: "cancelled"; durationMs: number } & HandoffRequestOrigin)
		| ({ action: "cleared"; clearCause: "tree" | "new" | "replaced"; durationMs: number } & HandoffRequestOrigin)
		| ({ action: "cleared"; clearCause: "successor_not_persisted"; handoffId: string; durationMs: number } & HandoffRequestOrigin)
	);

// ── schematic:watchdog ────────────────────────────────────────────────

export type WatchdogNudgeEvent = SchematicEventBase & {
	contextPercent: number | null;
	topicSet: boolean;
	readonly: boolean;
} & (
		| { kind: "default" | "topic_boundary"; handoffRequiredNow: false; eligible: boolean }
		| { kind: "requested_handoff"; handoffRequiredNow: true; eligible: true }
		| { kind: "requested_handoff"; handoffRequiredNow: false; eligible: false }
	);

// ── schematic:spawn_attempt_start / schematic:spawn_end ───────────────

/** The same shape as the spawn result's `details.route`. */
export type SpawnRoute =
	| { status: "inherited" }
	| { status: "routed"; group: string; provider: string; modelId: string }
	| { status: "unknown-fallback"; requestedGroup: string; provider: string; modelId: string };

export type SpawnRouteErrorReason = "empty" | "no-usable-models" | "missing-modality" | "constraint-unsatisfied";

/** Constraint names from the production registry only. */
export type SpawnConstraintKey = "modalities";

export interface SpawnAttemptStartEvent extends SchematicEventBase {
	spawnId: string;
	/** v1 has at most one attempt per invocation. */
	attempt: 1;
	childSessionId: string | null;
	route: SpawnRoute;
	thinkingRequested: SchematicThinkingLevel;
	thinkingEffective: SchematicThinkingLevel;
	constraintKeys: SpawnConstraintKey[];
	/** UTF-8 bytes of the caller's prompt. */
	promptBytes: number;
	toolCount: number;
	notebookPages: number;
	readonly: boolean;
	/** Live children at publication, this one included. */
	liveChildren: number;
}

interface SpawnEndCommon extends SchematicEventBase {
	spawnId: string;
	durationMs: number;
}

/** No child session was returned: the tool call threw. */
export type SpawnEndRejectedEvent = SpawnEndCommon & {
	attempts: 0;
	childSessionId: null;
	outcome: "rejected";
} & (
		| { errorKind: "no_model" | "constraint_invalid" }
		| { errorKind: "route"; routeErrorReason?: SpawnRouteErrorReason }
		| { errorKind: "session_create"; route: SpawnRoute }
		/** A3: `unknown` is allowed for rejections. */
		| { errorKind: "unknown"; route?: SpawnRoute }
	);

/** A child session was returned (it may never have been published). */
export type SpawnEndChildEvent = SpawnEndCommon & {
	attempts: 1;
	childSessionId: string | null;
	route: SpawnRoute;
	thinkingEffective: SchematicThinkingLevel;
	/** Present (true) only when accounting could not report the child's usage. */
	statsUnavailable?: true;
	/** UTF-8 bytes of the selected trimmed assistant answer before limiting; 0 when none. */
	resultBytes: number;
	truncated: boolean;
} & ({ outcome: "success" | "aborted" | "invalidated" } | { outcome: "error"; errorKind: "child_error" | "no_output" | "prompt" | "cleanup" | "unknown" });

export type SpawnEndEvent = SpawnEndRejectedEvent | SpawnEndChildEvent;

// ── schematic:notebook ────────────────────────────────────────────────

interface NotebookCounts {
	pageCount: number;
	epoch: number;
}

export type NotebookWriteEvent = SchematicEventBase &
	NotebookCounts &
	SchematicOrigin & { op: "write"; inputBytes: number } & (
		| { outcome: "stored"; overwrite: boolean; storedBytes: number; storedLines: number; clipped: boolean }
		| { outcome: "rejected"; rejectReason: "first_line_too_long" | "empty_after_truncation"; overwrite: boolean }
	);

/** A stale child write: no authoritative write point was reached, so no `overwrite`. */
export type NotebookWriteInvalidatedEvent = SchematicEventBase &
	NotebookCounts & { op: "write"; origin: "child"; spawnId: string; inputBytes: number; outcome: "rejected"; rejectReason: "invalidated" };

export type NotebookReadEvent = SchematicEventBase &
	NotebookCounts &
	SchematicOrigin & { op: "read" } & ({ found: true; bytes: number; readClipped: boolean } | { found: false; bytes: 0; readClipped: false });

export type NotebookIndexEvent = SchematicEventBase & NotebookCounts & SchematicOrigin & { op: "index" };

export type NotebookTopicSetEvent = SchematicEventBase &
	NotebookCounts & { op: "topic_set"; origin: "parent"; spawnId: null; topicSource: "human" | "agent" } & (
		{ topicOutcome: "set" | "unchanged" | "refused"; boundary: false } | { topicOutcome: "changed"; boundary: boolean }
	);

/** A2: `session_start` and `new` are amendments. */
export type NotebookRebuildCause = "tree" | "handoff" | "session_start" | "new";

export type NotebookRebuiltEvent = SchematicEventBase & NotebookCounts & { op: "rebuilt"; origin: "parent"; spawnId: null; rebuildCause: NotebookRebuildCause };

/** v1 producers never emit `pageHash`. */
export type NotebookEvent =
	NotebookWriteEvent | NotebookWriteInvalidatedEvent | NotebookReadEvent | NotebookIndexEvent | NotebookTopicSetEvent | NotebookRebuiltEvent;

// ── schematic:readonly / schematic:readonly_guard ─────────────────────

export type ReadonlyChangeEvent = SchematicEventBase & {
	pendingHandoffRequest: boolean;
} & (
		| { source: "command" | "shortcut" | "frontmatter"; enabled: true; previous: false }
		| { source: "command" | "shortcut" | "frontmatter"; enabled: false; previous: true }
		| { source: "flag"; enabled: true; previous: boolean }
		| { source: "branch"; enabled: true; previous: boolean }
		| { source: "branch"; enabled: false; previous: true }
	);

export type ReadonlyGuardEvent = SchematicEventBase &
	SchematicOrigin &
	(
		| { tool: "write" | "edit" | "powershell"; decision: "block"; blockKind: "tool"; enforcement: "classifier_only" }
		| { tool: "write" | "edit" | "powershell"; decision: "block"; blockKind: "tool"; enforcement: "os_sandbox"; sandbox: "sandbox-exec" | "bwrap" }
		| { tool: "bash"; decision: "block"; blockKind: "classifier" | "shell_launch" | "invalid_input"; enforcement: "classifier_only" }
		| {
				tool: "bash";
				decision: "block";
				blockKind: "classifier" | "shell_launch" | "invalid_input";
				enforcement: "os_sandbox";
				sandbox: "sandbox-exec" | "bwrap";
		  }
		| { tool: "bash"; decision: "sandbox"; enforcement: "os_sandbox"; sandbox: "sandbox-exec" | "bwrap" }
		| { tool: "bash"; decision: "allow"; enforcement: "classifier_only" }
	);

// ── schematic:model_groups_loaded / schematic:model_groups_changed ────

export interface ModelGroupsLoadedEvent extends SchematicEventBase {
	groupCount: number;
	projectScopeEnabled: boolean;
	unavailableCount: number;
	overrideCount: number;
	emptyModalityCount: number;
	staleModalityOverrideCount: number;
	loadIssueCount: number;
}

export type ModelGroupScope = "global" | "project";

export type ModelGroupsChangedEvent = SchematicEventBase & {
	groupCount: number;
} & (
		| { change: "created" | "updated" | "renamed"; scope: ModelGroupScope; memberCount: number }
		| { change: "moved"; scope: "global"; fromScope: "project"; memberCount: number }
		| { change: "moved"; scope: "project"; fromScope: "global"; memberCount: number }
		| { change: "deleted"; scope: ModelGroupScope }
	);

// ── schematic:frontmatter ─────────────────────────────────────────────

export type FrontmatterField = "model" | "model-group" | "thinking" | "readonly";

/** Selection directives in canonical order. */
export type FrontmatterSelectionFields = ["model"] | ["model", "thinking"] | ["model-group"] | ["model-group", "thinking"];

/** Every nonempty subset of the four fields, in canonical order. */
export type FrontmatterNonEmptyFields =
	| ["model"]
	| ["model-group"]
	| ["thinking"]
	| ["readonly"]
	| ["model", "model-group"]
	| ["model", "thinking"]
	| ["model", "readonly"]
	| ["model-group", "thinking"]
	| ["model-group", "readonly"]
	| ["thinking", "readonly"]
	| ["model", "model-group", "thinking"]
	| ["model", "model-group", "readonly"]
	| ["model", "thinking", "readonly"]
	| ["model-group", "thinking", "readonly"]
	| ["model", "model-group", "thinking", "readonly"];

export type FrontmatterRouteErrorReason = SpawnRouteErrorReason | "set_model_failed";

export type FrontmatterSuccessRoute =
	| { status: "routed"; group: string; provider: string; modelId: string; thinking: SchematicThinkingLevel }
	| { status: "explicit-model"; provider: string; modelId: string; thinking?: SchematicThinkingLevel };

export interface FrontmatterErrorRoute {
	status: "error";
	group?: string;
	provider?: string;
	modelId?: string;
	thinking?: SchematicThinkingLevel;
}

/** A4: `ignored_headless` is not a v1 outcome; headless input emits nothing. */
export type FrontmatterEvent = SchematicEventBase & {
	kind: "skill" | "prompt";
} & (
		| { outcome: "applied"; fields: FrontmatterSelectionFields; route: FrontmatterSuccessRoute }
		| { outcome: "applied"; fields: ["thinking"]; route?: FrontmatterSuccessRoute }
		| { outcome: "applied"; fields: ["readonly"] }
		| { outcome: "selection_failed"; fields: FrontmatterSelectionFields; route: FrontmatterErrorRoute; routeErrorReason?: FrontmatterRouteErrorReason }
		| { outcome: "blocked_streaming"; fields: FrontmatterNonEmptyFields }
		| { outcome: "invalid"; fields: [] | [FrontmatterField] }
	);

// ── Channels ──────────────────────────────────────────────────────────

/** Every channel and its payload type. */
export interface SchematicEventMap {
	"schematic:handoff": HandoffEvent;
	"schematic:handoff_request": HandoffRequestEvent;
	"schematic:watchdog": WatchdogNudgeEvent;
	"schematic:spawn_attempt_start": SpawnAttemptStartEvent;
	"schematic:spawn_end": SpawnEndEvent;
	"schematic:notebook": NotebookEvent;
	"schematic:readonly": ReadonlyChangeEvent;
	"schematic:readonly_guard": ReadonlyGuardEvent;
	"schematic:model_groups_loaded": ModelGroupsLoadedEvent;
	"schematic:model_groups_changed": ModelGroupsChangedEvent;
	"schematic:frontmatter": FrontmatterEvent;
}

export type SchematicEventChannel = keyof SchematicEventMap;

export type SchematicEvent = SchematicEventMap[SchematicEventChannel];
