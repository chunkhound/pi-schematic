/**
 * Public Model Groups facts (contract pi-events/v1 §3.7, issue #119).
 *
 * - `schematic:model_groups_loaded`: the session-start load and validation (index.ts), emitted in
 *   its contract §5 position after the notebook rebuild and before readonly restoration. `groupCount`
 *   counts every loaded scope-qualified definition, shadowed globals included. No fact when no load
 *   occurred, and none for ordinary refreshes.
 * - `schematic:model_groups_changed`: a successfully completed logical `/model-groups` CRUD
 *   operation after its normal refresh (model-groups/tui.ts `onChanged`); `groupCount` counts
 *   effective groups after that refresh. Cancelled, failed, partially moved and
 *   saved-then-refresh-failed changes emit nothing.
 *
 * Model Group names are configuration identifiers but are not part of these payloads.
 */

import { emitPublic, eventSessionId, publicFact, type PublicFact, type SessionSource } from "../events.js";
import { getEffectiveModelGroups } from "./router.js";
import { summarizeBootValidation } from "./store.js";
import type { ModelGroupScope, ModelGroupsAccess, ModelGroupsBootValidation, ResolvedModelGroup } from "./types.js";

/** The session-start `model_groups_loaded` fact of the load that just ran. */
export function modelGroupsLoadedFact(owner: object, ctx: SessionSource, validation: ModelGroupsBootValidation, access: ModelGroupsAccess): PublicFact {
	const summary = summarizeBootValidation(validation.groups);
	return publicFact(owner, "schematic:model_groups_loaded", {
		sessionId: eventSessionId(ctx),
		groupCount: validation.groups.length,
		projectScopeEnabled: access.policy === "global-project",
		unavailableCount: summary.unavailableCount,
		overrideCount: summary.overrideCount,
		emptyModalityCount: summary.emptyModalityCount,
		staleModalityOverrideCount: summary.staleModalityOverrideCount,
		loadIssueCount: validation.loadIssues.length,
	});
}

/** A committed `/model-groups` change, as the TUI reports it after the normal refresh. */
export type ModelGroupsChange =
	| { change: "created" | "updated" | "renamed"; scope: ModelGroupScope; memberCount: number }
	| { change: "moved"; scope: ModelGroupScope; memberCount: number }
	| { change: "deleted"; scope: ModelGroupScope };

/** Emit a committed change; `groups` is the refreshed group list. */
export function emitModelGroupsChanged(owner: object, ctx: SessionSource, change: ModelGroupsChange, groups: ResolvedModelGroup[]): void {
	const sessionId = eventSessionId(ctx);
	const groupCount = getEffectiveModelGroups(groups).length;
	switch (change.change) {
		case "deleted":
			emitPublic(owner, "schematic:model_groups_changed", { sessionId, change: "deleted", scope: change.scope, groupCount });
			return;
		case "moved":
			emitPublic(
				owner,
				"schematic:model_groups_changed",
				change.scope === "global"
					? { sessionId, change: "moved", scope: "global", fromScope: "project", memberCount: change.memberCount, groupCount }
					: { sessionId, change: "moved", scope: "project", fromScope: "global", memberCount: change.memberCount, groupCount },
			);
			return;
		case "created":
		case "updated":
		case "renamed":
			emitPublic(owner, "schematic:model_groups_changed", {
				sessionId,
				change: change.change,
				scope: change.scope,
				memberCount: change.memberCount,
				groupCount,
			});
	}
}
