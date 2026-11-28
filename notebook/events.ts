/**
 * Public `schematic:notebook` facts (contract pi-events/v1, issue #119).
 *
 * - `write`: from inside the serialized write (notebook/store.ts `NotebookWriteObserver`): `stored`
 *   after a successful `appendEntry`, size `rejected` before the throw; a stale child write is
 *   `rejected/invalidated` with the originating notebook's last valid counts. Unexpected failures
 *   (an append failure included) emit nothing.
 * - `read` / `index`: once per successful operation, from the data actually returned; an
 *   invalidated child read/index throws and emits nothing.
 * - `topic_set`: the agent tool and the human `/notebook <topic>` command.
 * - `rebuilt`: `handoff` (handoff/boundary.ts), `tree` (index.ts session_tree), `session_start` and
 *   `new` (index.ts session_start, after the reset terminals), each with the final counts.
 *
 * Parent tools attribute facts to `origin: "parent"` and the session their `ctx` reports; a child's
 * tools to its explicit `ChildEventContext`. Page names, bodies and topic text are never emitted.
 */

import {
	emitPublic,
	eventSessionId,
	publicFact,
	utf8Bytes,
	type ChildEventContext,
	type EventAttribution,
	type PublicFact,
	type SessionSource,
} from "../events.js";
import type { NotebookRebuildCause } from "../event-types.js";
import type { SchematicState } from "../state.js";
import type { NotebookWriteObserver } from "./store.js";

/**
 * The final-state `rebuilt` fact of a notebook reconstruction (or `/new` reset) that just ran:
 * the resulting page count and epoch, captured now. Emit it after the transition's internal
 * reactions and in its contract §5 position.
 */
export function notebookRebuiltFact(state: SchematicState, ctx: SessionSource, rebuildCause: NotebookRebuildCause): PublicFact {
	return publicFact(state, "schematic:notebook", {
		sessionId: eventSessionId(ctx),
		op: "rebuilt",
		origin: "parent",
		spawnId: null,
		pageCount: state.notebookPages.size,
		epoch: state.epoch,
		rebuildCause,
	});
}

function counts(state: SchematicState): { pageCount: number; epoch: number } {
	return { pageCount: state.notebookPages.size, epoch: state.epoch };
}

/** The in-lock write observer of one write: emits its stored or size-rejected fact at the decision point. */
export function notebookWriteObserver(state: SchematicState, who: EventAttribution, content: string): NotebookWriteObserver {
	return {
		rejected: (rejectReason, overwrite) => {
			emitPublic(state, "schematic:notebook", {
				...who,
				op: "write",
				...counts(state),
				inputBytes: utf8Bytes(content),
				outcome: "rejected",
				rejectReason,
				overwrite,
			});
		},
		stored: (fact) => {
			emitPublic(state, "schematic:notebook", { ...who, op: "write", ...counts(state), inputBytes: utf8Bytes(content), outcome: "stored", ...fact });
		},
	};
}

// The notebook counts each `/new` reset replaced, keyed by the child-session epoch it ended: a stale
// child's notebook is the one that epoch's reset discarded, never the replacement state.
const resetCounts = new WeakMap<SchematicState, Map<number, { pageCount: number; epoch: number }>>();

/** Record the counts a `/new` is about to discard: at its session start, before reconstruction and reset. */
export function recordNotebookResetCounts(state: SchematicState): void {
	let byEpoch = resetCounts.get(state);
	if (byEpoch === undefined) {
		byEpoch = new Map();
		resetCounts.set(state, byEpoch);
	}
	byEpoch.set(state.childSessionEpoch, counts(state));
}

/** A stale child's write rejection: input size, no `overwrite`, the last valid counts of its originating notebook. */
export function emitNotebookWriteInvalidated(state: SchematicState, eventContext: ChildEventContext, originEpoch: number, content: unknown): void {
	if (typeof content !== "string") {
		return;
	}
	emitPublic(state, "schematic:notebook", {
		sessionId: eventContext.sessionId,
		op: "write",
		origin: "child",
		spawnId: eventContext.spawnId,
		...(resetCounts.get(state)?.get(originEpoch) ?? counts(state)),
		inputBytes: utf8Bytes(content),
		outcome: "rejected",
		rejectReason: "invalidated",
	});
}

/** A successful read, from the body actually returned (undefined: missing). */
export function emitNotebookRead(state: SchematicState, who: EventAttribution, body: string | undefined, readClipped: boolean): void {
	emitPublic(
		state,
		"schematic:notebook",
		body === undefined
			? { ...who, op: "read", ...counts(state), found: false, bytes: 0, readClipped: false }
			: { ...who, op: "read", ...counts(state), found: true, bytes: utf8Bytes(body), readClipped },
	);
}

/** A successful index. */
export function emitNotebookIndex(state: SchematicState, who: EventAttribution): void {
	emitPublic(state, "schematic:notebook", { ...who, op: "index", ...counts(state) });
}

/** A topic operation's outcome. `boundary`: the change opened a topic boundary. */
export function emitNotebookTopic(
	state: SchematicState,
	ctx: SessionSource | undefined,
	topicSource: "human" | "agent",
	outcome: { topicOutcome: "set" | "unchanged" | "refused"; boundary: false } | { topicOutcome: "changed"; boundary: boolean },
): void {
	emitPublic(state, "schematic:notebook", {
		sessionId: eventSessionId(ctx),
		op: "topic_set",
		origin: "parent",
		spawnId: null,
		...counts(state),
		topicSource,
		...outcome,
	});
}

/** The outcome of a `setActiveNotebookTopic` call that returned. */
export function topicSetOutcome(result: {
	changed: boolean;
	previous: string | null;
	boundaryHint: unknown;
}): { topicOutcome: "set" | "unchanged"; boundary: false } | { topicOutcome: "changed"; boundary: boolean } {
	if (!result.changed) {
		return { topicOutcome: "unchanged", boundary: false };
	}
	return result.previous === null ? { topicOutcome: "set", boundary: false } : { topicOutcome: "changed", boundary: result.boundaryHint !== null };
}
