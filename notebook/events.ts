/**
 * Public `schematic:notebook` facts (contract pi-events/v1, issue #119).
 *
 * - `rebuilt`: `handoff` (handoff/boundary.ts), `tree` (index.ts session_tree), `session_start` and
 *   `new` (index.ts session_start, after the reset terminals), each with the final counts.
 *
 * Page names, bodies and topic text are never emitted.
 */

import { eventSessionId, publicFact, type PublicFact, type SessionSource } from "../events.js";
import type { NotebookRebuildCause } from "../event-types.js";
import type { SchematicState } from "../state.js";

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
