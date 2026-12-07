/**
 * TypeBox source of the `pi-events/v1` payload schemas: the single definition of every
 * `schematic:*` channel's strict producer shape.
 *
 * - The JSON Schemas under contracts/pi-events/v1/schemas/ are generated from this module
 *   (`npm run generate:event-schemas`, scripts/generate-event-schemas.mjs) and checked in; a unit
 *   test fails when they drift. The conformance oracle reads only those JSON files.
 * - The public payload types in event-types.ts are `Static<>` of these schemas.
 *
 * Every variant is a closed object (`additionalProperties: false`); a channel is the `oneOf` of its
 * variants, which are mutually exclusive. This module imports only `typebox`, so the generator can
 * load it with Node's type stripping. Production code does not import it at runtime.
 *
 * Amendments A1–A6 to issue #119 are pending upstream acceptance; the fields they change carry an
 * "Amendment pending upstream acceptance" description.
 */

import { Type, type Static, type TSchema, type TSchemaOptions, type TUnion, type TUnsafe } from "typebox";

// ── Building blocks ───────────────────────────────────────────────────

type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };

/** Exactly one of `variants` (they are mutually exclusive); typed as their union. */
function oneOf<T extends TSchema[]>(variants: [...T], options: TSchemaOptions): TUnsafe<Static<TUnion<T>>> {
	return Type.Unsafe<Static<TUnion<T>>>({ ...options, oneOf: variants });
}

/** One of the listed string tuples, compared by value (`enum` of arrays). */
function tupleEnum<const T extends readonly (readonly string[])[]>(values: T): TUnsafe<Mutable<T[number]>> {
	return Type.Unsafe<Mutable<T[number]>>({ enum: values });
}

/** A nonnegative integer: counts, byte sizes, epochs. */
const Count = Type.Integer({ minimum: 0 });
/** Finite, nonnegative, monotonic elapsed milliseconds (fractional allowed). */
const Duration = Type.Number({ minimum: 0 });
/** A nonnegative, possibly fractional percentage (may exceed 100), or null when unknown. */
const Percent = Type.Union([Type.Number({ minimum: 0 }), Type.Null()]);
/** A nonempty opaque identifier. */
const Id = Type.String({ minLength: 1 });
const NullableId = Type.Union([Type.String({ minLength: 1 }), Type.Null()]);

/** Fields every payload carries. */
export const SchematicEventBaseSchema = Type.Object({
	/** Contract version. */
	v: Type.Literal(1),
	/** Integer epoch milliseconds at emission. */
	ts: Type.Integer({ minimum: 0 }),
	/** The emitting (parent) session; null when unavailable. Late facts keep their originating session. */
	sessionId: NullableId,
});

const BASE = SchematicEventBaseSchema.properties;

/** One closed variant: the common fields plus `properties`. */
function variant<P extends Record<string, TSchema>>(title: string, properties: P, options: TSchemaOptions = {}) {
	return Type.Object({ ...BASE, ...properties }, { title, ...options, additionalProperties: false });
}

/** Thinking levels as pi names them. */
export const ThinkingLevelSchema = Type.Enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

const PARENT = { origin: Type.Literal("parent"), spawnId: Type.Null() };
const CHILD = { origin: Type.Literal("child"), spawnId: Id };

/** Who caused a notebook or readonly-guard fact: `spawnId` is null for the parent and the spawn tool call ID for a child. */
export const SchematicOriginSchema = Type.Union([Type.Object(PARENT), Type.Object(CHILD)]);

const amendment = (text: string) => ({ description: `Amendment pending upstream acceptance: ${text}` });

// ── schematic:handoff ─────────────────────────────────────────────────

// instructionSource human means a /handoff direction supplied the instruction, so a required
// request was pending: trigger requested. enforcementAttempts appears on staged/rejected exactly
// when a required request was pending (trigger requested), and never on other phases.
const MODEL_TRIGGER = { trigger: Type.Literal("model"), instructionSource: Type.Literal("model") };
const REQUESTED_TRIGGER = { trigger: Type.Literal("requested"), instructionSource: Type.Enum(["human", "model"]) };

/** Trigger and instruction source of a handoff call: a human instruction only with a requested trigger. */
export const HandoffOriginSchema = Type.Union([Type.Object(MODEL_TRIGGER), Type.Object(REQUESTED_TRIGGER)]);

/** `enforcementAttempts`, required on the requested-trigger variant of staged and rejected phases. */
const ATTEMPTS = { enforcementAttempts: Count };

/** A handoff phase variant, once per trigger; `requested` adds fields only the requested-trigger variant has. */
function handoffPhase<P extends Record<string, TSchema>, R extends Record<string, TSchema>>(title: string, phase: P, requested: R) {
	const common = { toolCallId: Id, readonly: Type.Boolean() };
	return [
		variant(`${title} (model trigger)`, { ...common, ...MODEL_TRIGGER, ...phase }),
		variant(`${title} (requested trigger)`, { ...common, ...REQUESTED_TRIGGER, ...phase, ...requested }),
	] as const;
}

const REJECTED = { phase: Type.Literal("rejected"), handoffId: Type.Null() };
const STARTED = { handoffId: Id, durationMs: Duration };

export const HandoffEventSchema = oneOf(
	[
		...handoffPhase(
			"refused",
			{ phase: Type.Literal("refused"), handoffId: Type.Null(), refuseReason: Type.Enum(["not_alone", "extra_call", "failed_in_run", "readonly_blocked"]) },
			{},
		),
		...handoffPhase("rejected before the usage read", { ...REJECTED, rejectReason: Type.Literal("already_staged") }, ATTEMPTS),
		...handoffPhase(
			"rejected: empty instruction",
			{
				...REJECTED,
				rejectReason: Type.Literal("empty_instruction"),
				contextTokens: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
				contextPercent: Percent,
			},
			ATTEMPTS,
		),
		...handoffPhase(
			"rejected: usage unavailable",
			{ ...REJECTED, rejectReason: Type.Literal("usage_unavailable"), contextTokens: Type.Null(), contextPercent: Percent },
			ATTEMPTS,
		),
		...handoffPhase(
			"rejected: below threshold",
			{ ...REJECTED, rejectReason: Type.Literal("below_threshold"), contextTokens: Type.Number({ minimum: 0 }), contextPercent: Percent },
			ATTEMPTS,
		),
		...handoffPhase(
			"staged",
			{
				phase: Type.Literal("staged"),
				handoffId: Id,
				contextTokens: Type.Number({ minimum: 0 }),
				contextPercent: Percent,
				/** UTF-8 bytes of the resolved trimmed instruction. */
				instructionBytes: Count,
				/** UTF-8 bytes of the resolved context, 0 when absent. */
				contextBytes: Count,
				discardRequested: Count,
				notebookPages: Count,
				topicSet: Type.Boolean(),
			},
			ATTEMPTS,
		),
		...handoffPhase(
			"completed",
			{
				phase: Type.Literal("completed"),
				...STARTED,
				successorRan: Type.Boolean(),
				pagesKept: Count,
				pagesDiscarded: Count,
				discardNotPersisted: Count,
			},
			{},
		),
		...handoffPhase(
			"failed: successor not persisted",
			{
				phase: Type.Literal("failed"),
				...STARTED,
				failReason: Type.Literal("successor_not_persisted"),
				contextCut: Type.Literal(true),
				requestStillPending: Type.Literal(false),
			},
			{},
		),
		...handoffPhase(
			"failed without a cut",
			{
				phase: Type.Literal("failed"),
				...STARTED,
				failReason: Type.Enum(["aborted", "turn_failed", "result_missing", "no_boundary", "not_persisted"]),
				contextCut: Type.Literal(false),
				requestStillPending: Type.Boolean(),
			},
			{},
		),
		...handoffPhase("abandoned", { phase: Type.Literal("abandoned"), ...STARTED, abandonCause: Type.Enum(["tree", "new"]) }, {}),
	],
	{
		title: "schematic:handoff",
		description:
			"One handoff lifecycle phase. Producer shape: closed per phase. instructionSource human implies trigger requested; enforcementAttempts appears on staged and rejected exactly when trigger is requested, never on other phases.",
	},
);

// ── schematic:handoff_request ─────────────────────────────────────────

const REQUEST_COMMON = {
	requestId: Type.String({ minLength: 1, ...amendment("A1 (opaque request ID).") }),
	eligible: Type.Union([Type.Boolean(), Type.Null()], amendment("A5 (null when no usage sample was already obtained).")),
	enforcementAttempts: Count,
	maxAttempts: Count,
	readonly: Type.Boolean(),
};
const COMMAND_SOURCE = { source: Type.Literal("command"), instructionSource: Type.Literal("human") };
const BOUNDARY_SOURCE = { source: Type.Literal("topic_boundary"), instructionSource: Type.Literal("model") };

/** The request terminals, once per source. */
function requestTerminals<S extends Record<string, TSchema>>(label: string, source: S) {
	const ended = { ...REQUEST_COMMON, ...source };
	return [
		variant(`fulfilled (${label})`, { ...ended, action: Type.Literal("fulfilled"), handoffId: Id, durationMs: Duration }),
		variant(`cancelled (${label})`, { ...ended, action: Type.Literal("cancelled"), durationMs: Duration }),
		variant(`cleared (${label})`, {
			...ended,
			action: Type.Literal("cleared"),
			clearCause: Type.Enum(["tree", "new", "replaced"], amendment("A1 adds replaced.")),
			durationMs: Duration,
		}),
		variant(`cleared: successor not persisted (${label})`, {
			...ended,
			action: Type.Literal("cleared"),
			clearCause: Type.Literal("successor_not_persisted", amendment("A1.")),
			handoffId: Id,
			durationMs: Duration,
		}),
	] as const;
}

export const HandoffRequestEventSchema = oneOf(
	[
		variant("requested", { ...REQUEST_COMMON, ...COMMAND_SOURCE, action: Type.Literal("requested") }),
		variant("promoted", { ...REQUEST_COMMON, ...BOUNDARY_SOURCE, action: Type.Literal("promoted") }),
		...requestTerminals("command", COMMAND_SOURCE),
		...requestTerminals("topic_boundary", BOUNDARY_SOURCE),
	],
	{ title: "schematic:handoff_request", description: "Required handoff request lifecycle. A1 and A5 are amendments pending upstream acceptance." },
);

// ── schematic:watchdog ────────────────────────────────────────────────

const NUDGE = { contextPercent: Percent, topicSet: Type.Boolean(), readonly: Type.Boolean() };

export const WatchdogEventSchema = oneOf(
	[
		variant("advisory", { ...NUDGE, kind: Type.Enum(["default", "topic_boundary"]), handoffRequiredNow: Type.Literal(false), eligible: Type.Boolean() }),
		variant(
			"requested handoff, counted",
			{ ...NUDGE, kind: Type.Literal("requested_handoff"), handoffRequiredNow: Type.Literal(true), eligible: Type.Literal(true) },
			{
				$comment:
					"handoffRequiredNow true is the eligible hand-off-now nudge: its injection marks the run for enforcement counting at settle (eligibleNudgeDelivered). Verified against watchdog.ts and handoff/boundary.ts: an eligible requested nudge always sets that mark, also while the request's handoff call is recorded (toolCalled), because the settle sees toolCalled reset by any failed handoff first. The only eligible requested nudge that is then not counted is one whose request ends (fulfilled, cleared, cancelled) before that settle; the flag describes the nudge as injected, not a later outcome. So no 'eligible but not counted' variant is needed.",
			},
		),
		variant("requested handoff, ineligible", {
			...NUDGE,
			kind: Type.Literal("requested_handoff"),
			handoffRequiredNow: Type.Literal(false),
			eligible: Type.Literal(false),
		}),
	],
	{ title: "schematic:watchdog", description: "One injected watchdog nudge." },
);

// ── schematic:spawn_attempt_start / schematic:spawn_end ───────────────

/** The same shape as the spawn result's `details.route`. */
export const SpawnRouteSchema = oneOf(
	[
		Type.Object({ status: Type.Literal("inherited") }, { additionalProperties: false }),
		Type.Object({ status: Type.Literal("routed"), group: Id, provider: Id, modelId: Id }, { additionalProperties: false }),
		Type.Object({ status: Type.Literal("unknown-fallback"), requestedGroup: Id, provider: Id, modelId: Id }, { additionalProperties: false }),
	],
	{},
);

export const SpawnRouteErrorReasonSchema = Type.Enum(["empty", "no-usable-models", "missing-modality", "constraint-unsatisfied"]);

export const SpawnAttemptStartEventSchema = oneOf(
	[
		variant("attempt start", {
			spawnId: Id,
			/** v1 has at most one attempt per invocation. */
			attempt: Type.Literal(1),
			childSessionId: NullableId,
			route: SpawnRouteSchema,
			thinkingRequested: ThinkingLevelSchema,
			thinkingEffective: ThinkingLevelSchema,
			/** Constraint names from the production registry only. */
			constraintKeys: Type.Array(Type.Enum(["modalities"]), { uniqueItems: true }),
			/** UTF-8 bytes of the caller's prompt. */
			promptBytes: Count,
			toolCount: Count,
			notebookPages: Count,
			readonly: Type.Boolean(),
			/** Live children at publication, this one included. */
			liveChildren: Type.Integer({ minimum: 1 }),
		}),
	],
	{ title: "schematic:spawn_attempt_start", description: "A child session became the live child (v1: one attempt per invocation)." },
);

const SPAWN_END = { spawnId: Id, durationMs: Duration };
/** No child session was returned: the tool call threw. */
const SPAWN_REJECTED = { ...SPAWN_END, attempts: Type.Literal(0), childSessionId: Type.Null(), outcome: Type.Literal("rejected") };
/** A child session was returned (it may never have been published). */
const SPAWN_CHILD = {
	...SPAWN_END,
	attempts: Type.Literal(1),
	childSessionId: NullableId,
	route: SpawnRouteSchema,
	thinkingEffective: ThinkingLevelSchema,
	/** Present (true) only when accounting could not report the child's usage. */
	statsUnavailable: Type.Optional(Type.Literal(true)),
	/** UTF-8 bytes of the selected trimmed assistant answer before limiting; 0 when none. */
	resultBytes: Count,
	truncated: Type.Boolean(),
};

export const SpawnEndEventSchema = oneOf(
	[
		variant("rejected before route", { ...SPAWN_REJECTED, errorKind: Type.Enum(["no_model", "constraint_invalid"]) }),
		variant("rejected: route", { ...SPAWN_REJECTED, errorKind: Type.Literal("route"), routeErrorReason: Type.Optional(SpawnRouteErrorReasonSchema) }),
		variant("rejected: session create", { ...SPAWN_REJECTED, errorKind: Type.Literal("session_create"), route: SpawnRouteSchema }),
		variant("rejected: unknown", { ...SPAWN_REJECTED, errorKind: Type.Literal("unknown", amendment("A3.")), route: Type.Optional(SpawnRouteSchema) }),
		variant("child: success, aborted or invalidated", { ...SPAWN_CHILD, outcome: Type.Enum(["success", "aborted", "invalidated"]) }),
		variant("child: error", {
			...SPAWN_CHILD,
			outcome: Type.Literal("error"),
			errorKind: Type.Enum(["child_error", "no_output", "prompt", "cleanup", "unknown"]),
		}),
	],
	{ title: "schematic:spawn_end", description: "Exactly one per spawn invocation. A3 (unknown rejection) is an amendment pending upstream acceptance." },
);

// ── schematic:notebook ────────────────────────────────────────────────

const COUNTS = { pageCount: Count, epoch: Count };
const SIZE_REJECTION = Type.Enum(["first_line_too_long", "empty_after_truncation"]);

/** The parent or child variants of the attributed notebook operations. */
function notebookOps<O extends Record<string, TSchema>>(label: string, origin: O) {
	const common = { ...COUNTS, ...origin };
	return [
		variant(`write stored (${label})`, {
			...common,
			op: Type.Literal("write"),
			inputBytes: Count,
			outcome: Type.Literal("stored"),
			overwrite: Type.Boolean(),
			storedBytes: Count,
			storedLines: Count,
			clipped: Type.Boolean(),
		}),
		variant(`write rejected by size (${label})`, {
			...common,
			op: Type.Literal("write"),
			inputBytes: Count,
			outcome: Type.Literal("rejected"),
			rejectReason: SIZE_REJECTION,
			overwrite: Type.Boolean(),
		}),
		variant(`read found (${label})`, { ...common, op: Type.Literal("read"), found: Type.Literal(true), bytes: Count, readClipped: Type.Boolean() }),
		variant(`read missing (${label})`, {
			...common,
			op: Type.Literal("read"),
			found: Type.Literal(false),
			bytes: Type.Literal(0),
			readClipped: Type.Literal(false),
		}),
		variant(`index (${label})`, { ...common, op: Type.Literal("index") }),
	] as const;
}

const TOPIC = { ...COUNTS, ...PARENT, op: Type.Literal("topic_set"), topicSource: Type.Enum(["human", "agent"]) };

export const NotebookEventSchema = oneOf(
	[
		...notebookOps("parent", PARENT),
		...notebookOps("child", CHILD),
		// A stale child write: no authoritative write point was reached, so no `overwrite`.
		variant("write rejected: invalidated child", {
			...COUNTS,
			...CHILD,
			op: Type.Literal("write"),
			inputBytes: Count,
			outcome: Type.Literal("rejected"),
			rejectReason: Type.Literal("invalidated"),
		}),
		variant("topic set without a boundary", { ...TOPIC, topicOutcome: Type.Enum(["set", "unchanged", "refused"]), boundary: Type.Literal(false) }),
		variant("topic changed", { ...TOPIC, topicOutcome: Type.Literal("changed"), boundary: Type.Boolean() }),
		variant("rebuilt", {
			...COUNTS,
			...PARENT,
			op: Type.Literal("rebuilt"),
			rebuildCause: Type.Enum(["tree", "handoff", "session_start", "new"], amendment("A2 adds session_start and new.")),
		}),
	],
	{
		title: "schematic:notebook",
		description: "Notebook write/read/index/topic/rebuild facts. pageHash is never emitted by this producer. A2 is pending upstream acceptance.",
	},
);

// ── schematic:readonly / schematic:readonly_guard ─────────────────────

const POSTURE = { pendingHandoffRequest: Type.Boolean() };
const TOGGLE = Type.Enum(["command", "shortcut", "frontmatter"]);

export const ReadonlyEventSchema = oneOf(
	[
		variant("toggle on", { ...POSTURE, source: TOGGLE, enabled: Type.Literal(true), previous: Type.Literal(false) }),
		variant("toggle off", { ...POSTURE, source: TOGGLE, enabled: Type.Literal(false), previous: Type.Literal(true) }),
		variant("flag restoration", { ...POSTURE, source: Type.Literal("flag"), enabled: Type.Literal(true), previous: Type.Boolean() }),
		variant("branch restoration on", { ...POSTURE, source: Type.Literal("branch"), enabled: Type.Literal(true), previous: Type.Boolean() }),
		variant("branch restoration off", { ...POSTURE, source: Type.Literal("branch"), enabled: Type.Literal(false), previous: Type.Literal(true) }),
	],
	{ title: "schematic:readonly", description: "Readonly posture change or restoration (final posture only)." },
);

const CLASSIFIER_ONLY = { enforcement: Type.Literal("classifier_only") };
const OS_SANDBOX = { enforcement: Type.Literal("os_sandbox"), sandbox: Type.Enum(["sandbox-exec", "bwrap"]) };
const TOOL_BLOCK = { tool: Type.Enum(["write", "edit", "powershell"]), decision: Type.Literal("block"), blockKind: Type.Literal("tool") };
const BASH_BLOCK = { tool: Type.Literal("bash"), decision: Type.Literal("block"), blockKind: Type.Enum(["classifier", "shell_launch", "invalid_input"]) };

/** The guard decisions, once per origin. */
function guardDecisions<O extends Record<string, TSchema>>(label: string, origin: O) {
	return [
		variant(`tool block, classifier only (${label})`, { ...origin, ...CLASSIFIER_ONLY, ...TOOL_BLOCK }),
		variant(`tool block, os sandbox (${label})`, { ...origin, ...OS_SANDBOX, ...TOOL_BLOCK }),
		variant(`bash block, classifier only (${label})`, { ...origin, ...CLASSIFIER_ONLY, ...BASH_BLOCK }),
		variant(`bash block, os sandbox (${label})`, { ...origin, ...OS_SANDBOX, ...BASH_BLOCK }),
		variant(`bash sandboxed (${label})`, { ...origin, ...OS_SANDBOX, tool: Type.Literal("bash"), decision: Type.Literal("sandbox") }),
		variant(`bash allowed (${label})`, { ...origin, ...CLASSIFIER_ONLY, tool: Type.Literal("bash"), decision: Type.Literal("allow") }),
	] as const;
}

export const ReadonlyGuardEventSchema = oneOf([...guardDecisions("parent", PARENT), ...guardDecisions("child", CHILD)], {
	title: "schematic:readonly_guard",
	description:
		"One actual readonly guard decision. allow and sandbox occur for bash only. enforcement is the observed guard posture, not machine capability or proof a blocked call launched a sandbox. Unprobed tool/invalid-input blocks report classifier_only without probing; this does not assert OS sandbox unavailability (contract section 3.6).",
});

// ── schematic:model_groups_loaded / schematic:model_groups_changed ────

export const ModelGroupsLoadedEventSchema = oneOf(
	[
		variant("loaded", {
			groupCount: Count,
			projectScopeEnabled: Type.Boolean(),
			unavailableCount: Count,
			overrideCount: Count,
			emptyModalityCount: Count,
			staleModalityOverrideCount: Count,
			loadIssueCount: Count,
		}),
	],
	{ title: "schematic:model_groups_loaded", description: "Model Groups loaded and validated at session start." },
);

export const ModelGroupScopeSchema = Type.Enum(["global", "project"]);

export const ModelGroupsChangedEventSchema = oneOf(
	[
		variant("created, updated or renamed", {
			change: Type.Enum(["created", "updated", "renamed"]),
			scope: ModelGroupScopeSchema,
			groupCount: Count,
			memberCount: Count,
		}),
		variant("moved to global", {
			change: Type.Literal("moved"),
			scope: Type.Literal("global"),
			groupCount: Count,
			fromScope: Type.Literal("project"),
			memberCount: Count,
		}),
		variant("moved to project", {
			change: Type.Literal("moved"),
			scope: Type.Literal("project"),
			groupCount: Count,
			fromScope: Type.Literal("global"),
			memberCount: Count,
		}),
		variant("deleted", { change: Type.Literal("deleted"), scope: ModelGroupScopeSchema, groupCount: Count }),
	],
	{ title: "schematic:model_groups_changed", description: "A committed /model-groups change after its normal refresh." },
);

// ── schematic:frontmatter ─────────────────────────────────────────────

export const FrontmatterFieldSchema = Type.Enum(["model", "model-group", "thinking", "readonly"]);

/** Selection directives in canonical order. */
export const FrontmatterSelectionFieldsSchema = tupleEnum([["model"], ["model", "thinking"], ["model-group"], ["model-group", "thinking"]]);

/** Every nonempty subset of the four fields, in canonical order. */
export const FrontmatterNonEmptyFieldsSchema = tupleEnum([
	["model"],
	["model-group"],
	["thinking"],
	["readonly"],
	["model", "model-group"],
	["model", "thinking"],
	["model", "readonly"],
	["model-group", "thinking"],
	["model-group", "readonly"],
	["thinking", "readonly"],
	["model", "model-group", "thinking"],
	["model", "model-group", "readonly"],
	["model", "thinking", "readonly"],
	["model-group", "thinking", "readonly"],
	["model", "model-group", "thinking", "readonly"],
]);

export const FrontmatterRouteErrorReasonSchema = Type.Enum(["empty", "no-usable-models", "missing-modality", "constraint-unsatisfied", "set_model_failed"]);

export const FrontmatterSuccessRouteSchema = oneOf(
	[
		Type.Object({ status: Type.Literal("routed"), group: Id, provider: Id, modelId: Id, thinking: ThinkingLevelSchema }, { additionalProperties: false }),
		Type.Object(
			// `thinking` only when known: a model-only explicit selection omits an unknown thinking level.
			{ status: Type.Literal("explicit-model"), provider: Id, modelId: Id, thinking: Type.Optional(ThinkingLevelSchema) },
			{ additionalProperties: false },
		),
	],
	{},
);

export const FrontmatterErrorRouteSchema = Type.Object(
	{
		status: Type.Literal("error"),
		group: Type.Optional(Id),
		provider: Type.Optional(Id),
		modelId: Type.Optional(Id),
		thinking: Type.Optional(ThinkingLevelSchema),
	},
	{ additionalProperties: false },
);

const KIND = { kind: Type.Enum(["skill", "prompt"]) };

export const FrontmatterEventSchema = oneOf(
	[
		variant("applied selection", { ...KIND, outcome: Type.Literal("applied"), fields: FrontmatterSelectionFieldsSchema, route: FrontmatterSuccessRouteSchema }),
		// Only selection facts carry a route (contract section 3.7).
		variant("applied thinking only", { ...KIND, outcome: Type.Literal("applied"), fields: tupleEnum([["thinking"]]) }),
		variant("applied readonly", { ...KIND, outcome: Type.Literal("applied"), fields: tupleEnum([["readonly"]]) }),
		variant("selection failed", {
			...KIND,
			outcome: Type.Literal("selection_failed"),
			fields: FrontmatterSelectionFieldsSchema,
			route: FrontmatterErrorRouteSchema,
			routeErrorReason: Type.Optional(FrontmatterRouteErrorReasonSchema),
		}),
		variant("blocked while streaming", { ...KIND, outcome: Type.Literal("blocked_streaming"), fields: FrontmatterNonEmptyFieldsSchema }),
		variant("invalid", { ...KIND, outcome: Type.Literal("invalid"), fields: tupleEnum([[], ["model"], ["model-group"], ["thinking"], ["readonly"]]) }),
	],
	{
		title: "schematic:frontmatter",
		description: "Decision-level skill/prompt frontmatter facts. A4 removes ignored_headless (pending upstream acceptance).",
	},
);

// ── Channels ──────────────────────────────────────────────────────────

/** Every channel's payload schema; the generator writes each to the file manifest.json names for it. */
export const SCHEMATIC_EVENT_SCHEMAS = {
	"schematic:handoff": HandoffEventSchema,
	"schematic:handoff_request": HandoffRequestEventSchema,
	"schematic:watchdog": WatchdogEventSchema,
	"schematic:spawn_attempt_start": SpawnAttemptStartEventSchema,
	"schematic:spawn_end": SpawnEndEventSchema,
	"schematic:notebook": NotebookEventSchema,
	"schematic:readonly": ReadonlyEventSchema,
	"schematic:readonly_guard": ReadonlyGuardEventSchema,
	"schematic:model_groups_loaded": ModelGroupsLoadedEventSchema,
	"schematic:model_groups_changed": ModelGroupsChangedEventSchema,
	"schematic:frontmatter": FrontmatterEventSchema,
} as const;
