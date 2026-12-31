/**
 * Solo toggle feature: the concrete `ToggleFeature` for solo mode.
 * Solo on blocks `spawn` at call time in `index.ts`; the tool stays
 * registered and advertised so the prompt cache stays intact.
 *
 * Copy lives in `notifications.ts`; lifecycle is generic (`feature.ts`).
 */

import { buildSoloFrontmatterNotification, SOLO_ACTIVE_SUMMARY, SOLO_COMMAND_DESCRIPTION, SOLO_DISABLED_SUMMARY } from "../notifications.js";
import type { SchematicState } from "../state.js";
import type { ToggleFeature } from "./feature.js";

function soloNudge(s: SchematicState): string {
	return s.soloEnabled ? SOLO_ACTIVE_SUMMARY : SOLO_DISABLED_SUMMARY;
}

export const soloFeature: ToggleFeature = {
	id: "solo",
	flagName: "solo",
	flagEnabledValue: true,
	flagDescription: "Start in solo mode",
	commandName: "solo",
	commandDescription: SOLO_COMMAND_DESCRIPTION,
	shortcut: "ctrl+shift+s",
	settingsKey: "solo",
	frontmatterKey: "solo",
	defaultEnabled: false,
	isEnabled: (s) => s.soloEnabled,
	setEnabled: (s, v) => {
		s.soloEnabled = v;
	},
	labels: { enabled: SOLO_ACTIVE_SUMMARY, disabled: SOLO_DISABLED_SUMMARY, status: "\u{1F9CD} solo" },
	modeEffect: SOLO_ACTIVE_SUMMARY,
	nudge: soloNudge,
	// Only an enabled solo needs re-announcing on rehydrate; turning it off must stay silent.
	rehydrateNudge: (s) => s.soloEnabled,
	clearPendingNudgeOnRehydrate: true,
	frontmatterNotification: (enabled, commandRef) => buildSoloFrontmatterNotification(enabled, commandRef),
};
