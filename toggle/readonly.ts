/**
 * Readonly toggle feature: the concrete `ToggleFeature` for readonly mode.
 *
 * Copy lives in `notifications.ts`; handoff eligibility in
 * `handoff/eligibility.ts`. This module knows the generic contract
 * (`feature.ts`), never the reverse.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isHandoffEligible, normalizeContextPercent } from "../handoff/eligibility.js";
import {
	buildReadonlyDisabledContextSuffix,
	buildReadonlyFrontmatterNotification,
	READONLY_ACTIVE_SUMMARY,
	READONLY_COMMAND_DESCRIPTION,
	READONLY_DISABLED_SUMMARY,
	READONLY_ENABLED_STATUS,
	READONLY_HANDOFF_EXCEPTION_SUMMARY,
	READONLY_PENDING_HANDOFF_READONLY_OFF_NOTIFICATION,
	READONLY_PENDING_HANDOFF_READONLY_ON_NOTIFICATION,
} from "../notifications.js";
import type { SchematicState } from "../state.js";
import type { ToggleFeature } from "./feature.js";

function readonlyNudge(s: SchematicState, ctx: ExtensionContext): string {
	const usage = ctx.getContextUsage();
	if (s.readonlyEnabled) {
		const exception = s.pendingRequestedHandoff !== null || (s.pendingTopicBoundaryHint?.source === "human" && isHandoffEligible(usage));
		return exception ? READONLY_HANDOFF_EXCEPTION_SUMMARY : READONLY_ACTIVE_SUMMARY;
	}
	const percent = normalizeContextPercent(usage?.percent);
	return READONLY_DISABLED_SUMMARY + (percent !== null && percent >= 30 ? buildReadonlyDisabledContextSuffix(percent) : "");
}

// Only manual toggles announce the pending-handoff outcome; frontmatter application does not.
function readonlyOnToggle(ctx: ExtensionContext, s: SchematicState, enabled: boolean, source: "manual" | "frontmatter"): void {
	if (source !== "manual" || !s.pendingRequestedHandoff) {
		return;
	}
	ctx.ui.notify(enabled ? READONLY_PENDING_HANDOFF_READONLY_ON_NOTIFICATION : READONLY_PENDING_HANDOFF_READONLY_OFF_NOTIFICATION, "info");
}

export const readonlyFeature: ToggleFeature = {
	id: "readonly",
	flagName: "readonly",
	flagEnabledValue: true,
	flagDescription: "Start in readonly mode",
	commandName: "readonly",
	commandDescription: READONLY_COMMAND_DESCRIPTION,
	shortcut: "ctrl+shift+r",
	settingsKey: "readonly",
	frontmatterKey: "readonly",
	defaultEnabled: false,
	isEnabled: (s) => s.readonlyEnabled,
	setEnabled: (s, v) => {
		s.readonlyEnabled = v;
	},
	labels: { enabled: READONLY_ENABLED_STATUS, disabled: READONLY_DISABLED_SUMMARY, status: "\u{1F512} readonly" },
	modeEffect: READONLY_ACTIVE_SUMMARY,
	nudge: readonlyNudge,
	rehydrateNudge: (s, wasEnabled) => s.readonlyEnabled || wasEnabled,
	frontmatterNotification: (enabled, commandRef) => buildReadonlyFrontmatterNotification(enabled, commandRef),
	onToggle: readonlyOnToggle,
};
