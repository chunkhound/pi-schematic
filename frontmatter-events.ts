/**
 * Public `schematic:frontmatter` decision facts (contract pi-events/v1 §3.7, issue #119).
 *
 * Zero or more facts per interactive input, each at an existing decision point: the streaming
 * block, the issue-reporting path, the preflight model/group/thinking application or selection
 * failure, and the deferred readonly decision. Headless, extension-sourced, bypassed and no-action
 * input emits nothing (A4), and nothing here parses or reads anything an event alone would need.
 * Skill and prompt names, file paths and error text are never emitted; provider/model IDs and
 * Model Group names are configuration identifiers.
 */

import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type {
	FrontmatterErrorRoute,
	FrontmatterField,
	FrontmatterNonEmptyFields,
	FrontmatterRouteErrorReason,
	FrontmatterSelectionFields,
	FrontmatterSuccessRoute,
} from "./event-types.js";
import { emitPublic, eventSessionId, type SessionSource } from "./events.js";
import type { FrontmatterIssue } from "./frontmatter-cache.js";

/** Reports one input's frontmatter decisions; built per input for its skill or prompt. */
export interface FrontmatterReporter {
	blockedStreaming(present: { model: boolean; group: boolean; thinking: boolean; readonly: boolean }): void;
	invalid(issue: FrontmatterIssue): void;
	applied(fields: FrontmatterSelectionFields, route: FrontmatterSuccessRoute): void;
	appliedThinking(): void;
	appliedReadonly(): void;
	selectionFailed(fields: FrontmatterSelectionFields, route: FrontmatterErrorRoute, routeErrorReason?: FrontmatterRouteErrorReason): void;
}

const ISSUE_FIELDS: Record<FrontmatterIssue["kind"], [] | [FrontmatterField]> = {
	"invalid-readonly-value": ["readonly"],
	"invalid-model-group-value": ["model-group"],
	"invalid-explicit-model-value": ["model"],
	"invalid-thinking-value": ["thinking"],
	"malformed-frontmatter": [],
	"unreadable-file": [],
};

/** Selection fields: the explicit model or the group, plus thinking when explicitly supplied. */
export function selectionFields(primary: "model" | "model-group", thinking: ModelThinkingLevel | null): FrontmatterSelectionFields {
	if (primary === "model") {
		return thinking === null ? ["model"] : ["model", "thinking"];
	}
	return thinking === null ? ["model-group"] : ["model-group", "thinking"];
}

/** The refused directives as a nonempty canonical-order field list; null when none. */
function blockedFields(present: { model: boolean; group: boolean; thinking: boolean; readonly: boolean }): FrontmatterNonEmptyFields | null {
	const fields: FrontmatterField[] = [];
	if (present.model) {
		fields.push("model");
	}
	if (present.group) {
		fields.push("model-group");
	}
	if (present.thinking) {
		fields.push("thinking");
	}
	if (present.readonly) {
		fields.push("readonly");
	}
	return isNonEmptyFields(fields) ? fields : null;
}

// Canonical order and uniqueness hold by construction in blockedFields; only emptiness remains.
function isNonEmptyFields(fields: FrontmatterField[]): fields is FrontmatterNonEmptyFields {
	return fields.length > 0;
}

/** The reporter for one input of a skill (`skill`) or prompt command (`command`). */
export function frontmatterReporter(owner: object, ctx: SessionSource, type: "skill" | "command"): FrontmatterReporter {
	const kind = type === "skill" ? "skill" : "prompt";
	const base = () => ({ sessionId: eventSessionId(ctx), kind }) as const;
	return {
		blockedStreaming: (present) => {
			const fields = blockedFields(present);
			if (fields !== null) {
				emitPublic(owner, "schematic:frontmatter", { ...base(), outcome: "blocked_streaming", fields });
			}
		},
		invalid: (issue) => {
			emitPublic(owner, "schematic:frontmatter", { ...base(), outcome: "invalid", fields: ISSUE_FIELDS[issue.kind] });
		},
		applied: (fields, route) => {
			emitPublic(owner, "schematic:frontmatter", { ...base(), outcome: "applied", fields, route });
		},
		appliedThinking: () => {
			emitPublic(owner, "schematic:frontmatter", { ...base(), outcome: "applied", fields: ["thinking"] });
		},
		appliedReadonly: () => {
			emitPublic(owner, "schematic:frontmatter", { ...base(), outcome: "applied", fields: ["readonly"] });
		},
		selectionFailed: (fields, route, routeErrorReason) => {
			emitPublic(owner, "schematic:frontmatter", {
				...base(),
				outcome: "selection_failed",
				fields,
				route,
				...(routeErrorReason === undefined ? {} : { routeErrorReason }),
			});
		},
	};
}
