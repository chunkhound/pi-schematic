/**
 * Public payload types of pi-schematic's `schematic:*` lifecycle events, contract `pi-events/v1`.
 *
 * Type-only consumer surface: `import type { SchematicEventMap } from "@chunkhound/pi-schematic/events"`.
 * The normative contract is docs/contracts/pi-events-v1.md. Each payload type is `Static<>` of its
 * TypeBox schema in event-schemas.ts, the single source the JSON Schemas under
 * contracts/pi-events/v1/schemas/ are generated from, so these types and the strict producer
 * shapes cannot drift apart. Readers should accept optional fields a later v1 adds (see the
 * contract's versioning rules).
 *
 * This module declares types only and has no runtime value. Its type imports need the `typebox`
 * peer dependency's declarations, nothing else of pi-schematic's runtime.
 *
 * Amendments A1–A6 to issue #119 are pending upstream acceptance; the schema fields they change
 * carry an "Amendment pending upstream acceptance" description.
 */

import type { Static } from "typebox";
import type * as Schemas from "./event-schemas.js";

/** Contract version every payload carries as `v`. */
export type SchematicEventVersion = 1;

/** Fields every payload carries: `v`, the integer epoch `ts` and the emitting (parent) `sessionId`, null when unavailable. */
export type SchematicEventBase = Static<typeof Schemas.SchematicEventBaseSchema>;

/** Thinking levels as pi names them. */
export type SchematicThinkingLevel = Static<typeof Schemas.ThinkingLevelSchema>;

/** Who caused a notebook or readonly-guard fact: `spawnId` is null for the parent and the spawn tool call ID for a child. */
export type SchematicOrigin = Static<typeof Schemas.SchematicOriginSchema>;

// ── schematic:handoff ─────────────────────────────────────────────────

/**
 * One handoff lifecycle phase. `trigger: "model"` always has `instructionSource: "model"`; a
 * `requested` trigger may have either, and on `staged`/`rejected` it requires `enforcementAttempts`.
 */
export type HandoffEvent = Static<typeof Schemas.HandoffEventSchema>;

/** Trigger and instruction source of a handoff call: `instructionSource: "human"` only with `trigger: "requested"`. */
export type HandoffOrigin = Static<typeof Schemas.HandoffOriginSchema>;

export type HandoffRefusedEvent = Extract<HandoffEvent, { phase: "refused" }>;
export type HandoffRefuseReason = HandoffRefusedEvent["refuseReason"];
/** Rejected before the usage read: no usage fields. */
export type HandoffRejectedAlreadyStagedEvent = Extract<HandoffEvent, { phase: "rejected"; rejectReason: "already_staged" }>;
/** Rejected after the usage read: the usage fields of that sample (`contextTokens` is the exact or estimated value, null when unavailable). */
export type HandoffRejectedAfterUsageEvent = Exclude<Extract<HandoffEvent, { phase: "rejected" }>, { rejectReason: "already_staged" }>;
export type HandoffRejectReason = Extract<HandoffEvent, { phase: "rejected" }>["rejectReason"];
export type HandoffStagedEvent = Extract<HandoffEvent, { phase: "staged" }>;
export type HandoffCompletedEvent = Extract<HandoffEvent, { phase: "completed" }>;
export type HandoffFailedEvent = Extract<HandoffEvent, { phase: "failed" }>;
export type HandoffFailReason = HandoffFailedEvent["failReason"];
export type HandoffAbandonedEvent = Extract<HandoffEvent, { phase: "abandoned" }>;

// ── schematic:handoff_request ─────────────────────────────────────────

export type HandoffRequestEvent = Static<typeof Schemas.HandoffRequestEventSchema>;
/** A1: why a request was cleared; `replaced` and `successor_not_persisted` are amendments. */
export type HandoffRequestClearCause = Extract<HandoffRequestEvent, { action: "cleared" }>["clearCause"];

// ── schematic:watchdog ────────────────────────────────────────────────

export type WatchdogNudgeEvent = Static<typeof Schemas.WatchdogEventSchema>;

// ── schematic:spawn_attempt_start / schematic:spawn_end ───────────────

/** The same shape as the spawn result's `details.route`. */
export type SpawnRoute = Static<typeof Schemas.SpawnRouteSchema>;
export type SpawnRouteErrorReason = Static<typeof Schemas.SpawnRouteErrorReasonSchema>;
export type SpawnAttemptStartEvent = Static<typeof Schemas.SpawnAttemptStartEventSchema>;
/** Constraint names from the production registry only. */
export type SpawnConstraintKey = SpawnAttemptStartEvent["constraintKeys"][number];

export type SpawnEndEvent = Static<typeof Schemas.SpawnEndEventSchema>;
/** No child session was returned: the tool call threw. A3: `unknown` is allowed for rejections. */
export type SpawnEndRejectedEvent = Extract<SpawnEndEvent, { attempts: 0 }>;
/** A child session was returned (it may never have been published). */
export type SpawnEndChildEvent = Extract<SpawnEndEvent, { attempts: 1 }>;

// ── schematic:notebook ────────────────────────────────────────────────

/** v1 producers never emit `pageHash`. */
export type NotebookEvent = Static<typeof Schemas.NotebookEventSchema>;
export type NotebookWriteEvent = Exclude<Extract<NotebookEvent, { op: "write" }>, { rejectReason: "invalidated" }>;
/** A stale child write: no authoritative write point was reached, so no `overwrite`. */
export type NotebookWriteInvalidatedEvent = Extract<NotebookEvent, { op: "write"; rejectReason: "invalidated" }>;
export type NotebookReadEvent = Extract<NotebookEvent, { op: "read" }>;
export type NotebookIndexEvent = Extract<NotebookEvent, { op: "index" }>;
export type NotebookTopicSetEvent = Extract<NotebookEvent, { op: "topic_set" }>;
export type NotebookRebuiltEvent = Extract<NotebookEvent, { op: "rebuilt" }>;
/** A2: `session_start` and `new` are amendments. */
export type NotebookRebuildCause = NotebookRebuiltEvent["rebuildCause"];

// ── schematic:readonly / schematic:readonly_guard ─────────────────────

export type ReadonlyChangeEvent = Static<typeof Schemas.ReadonlyEventSchema>;
export type ReadonlyGuardEvent = Static<typeof Schemas.ReadonlyGuardEventSchema>;

// ── schematic:model_groups_loaded / schematic:model_groups_changed ────

export type ModelGroupsLoadedEvent = Static<typeof Schemas.ModelGroupsLoadedEventSchema>;
export type ModelGroupScope = Static<typeof Schemas.ModelGroupScopeSchema>;
export type ModelGroupsChangedEvent = Static<typeof Schemas.ModelGroupsChangedEventSchema>;

// ── schematic:frontmatter ─────────────────────────────────────────────

export type FrontmatterField = Static<typeof Schemas.FrontmatterFieldSchema>;
/** Selection directives in canonical order. */
export type FrontmatterSelectionFields = Static<typeof Schemas.FrontmatterSelectionFieldsSchema>;
/** Every nonempty subset of the four fields, in canonical order. */
export type FrontmatterNonEmptyFields = Static<typeof Schemas.FrontmatterNonEmptyFieldsSchema>;
export type FrontmatterRouteErrorReason = Static<typeof Schemas.FrontmatterRouteErrorReasonSchema>;
export type FrontmatterSuccessRoute = Static<typeof Schemas.FrontmatterSuccessRouteSchema>;
export type FrontmatterErrorRoute = Static<typeof Schemas.FrontmatterErrorRouteSchema>;
/** A4: `ignored_headless` is not a v1 outcome; headless input emits nothing. Only selection facts carry `route`. */
export type FrontmatterEvent = Static<typeof Schemas.FrontmatterEventSchema>;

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
