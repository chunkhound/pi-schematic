/**
 * Toggle lifecycle orchestration: manual controls, settings reading,
 * and branch rehydration for every registered `ToggleFeature`.
 *
 * The frontmatter pipeline stays in `index.ts` beside the cache it
 * drains; it imports `applyToggleChange` from here. This module is
 * the aggregate the composition root wires to Pi — it may depend on
 * concrete Pi APIs and `tui.ts`, unlike the leaf `feature.ts`.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { asPromise } from "../as-promise.js";
import type { SchematicState } from "../state.js";
import { updateIndicators } from "../tui.js";
import { readToggleSetting, resolveToggleEnabled, toggleEntryCustomType, type ToggleFeature, type ToggleSettingsResult } from "./feature.js";

// Single changed-toggle operation: state, feature hook, nudge arming, persistence.
// Source-specific notices and indicator timing stay in callers.
export function applyToggleChange(
	state: SchematicState,
	ctx: ExtensionContext,
	pi: ExtensionAPI,
	feature: ToggleFeature,
	enabled: boolean,
	source: "manual" | "frontmatter",
): void {
	feature.setEnabled(state, enabled);
	feature.onToggle?.(ctx, state, enabled, source);
	state.toggleNudgesPending.add(feature.id);
	pi.appendEntry(toggleEntryCustomType(feature.id), { enabled });
}

function toggleFeature(pi: ExtensionAPI, state: SchematicState, features: readonly ToggleFeature[], feature: ToggleFeature, ctx: ExtensionContext): void {
	if (!ctx.hasUI) {
		return;
	} // Toggle is a UI-only command, no-op in headless.
	const enabled = !feature.isEnabled(state);
	applyToggleChange(state, ctx, pi, feature, enabled, "manual");
	updateIndicators(ctx, state, features);
	ctx.ui.notify(enabled ? feature.labels.enabled : feature.labels.disabled, "info");
}

export function registerToggleControls(pi: ExtensionAPI, state: SchematicState, features: readonly ToggleFeature[]): void {
	for (const feature of features) {
		pi.registerFlag(feature.flagName, {
			description: feature.flagDescription,
			type: "boolean",
		});
		pi.registerCommand(feature.commandName, {
			description: feature.commandDescription,
			handler: (_args, ctx) =>
				asPromise(() => {
					toggleFeature(pi, state, features, feature, ctx);
				}),
		});
		if (feature.shortcut) {
			pi.registerShortcut(feature.shortcut, {
				description: `Toggle ${feature.id} mode`,
				// pi wraps the result in Promise.resolve(...).catch, which a synchronous throw would escape.
				handler: (ctx) =>
					asPromise(() => {
						if (ctx.isIdle()) {
							toggleFeature(pi, state, features, feature, ctx);
						}
					}),
			});
		}
	}
}

function warnToggleSettingsOnce(
	state: SchematicState,
	ctx: ExtensionContext,
	result: Extract<ToggleSettingsResult, { kind: "invalid-namespace" | "invalid-value" }>,
): void {
	if (state.settingsWarned) {
		return;
	}
	state.settingsWarned = true;
	if (ctx.hasUI) {
		const detail = result.kind === "invalid-value" ? `\`pi-schematic.${result.settingsKey}\` must be a boolean` : "expected an object with boolean values";
		ctx.ui.notify(`Invalid pi-schematic settings ignored: ${detail}.`, "warning");
	}
}

// Settings read lazily once, only on fallthrough to settings for a feature.
function createToggleSettingsReader(pi: ExtensionAPI, state: SchematicState, ctx: ExtensionContext): (feature: ToggleFeature) => boolean | undefined {
	let rawSettings: unknown;
	let settingsRead = false;
	return (feature) => {
		if (!settingsRead) {
			settingsRead = true;
			rawSettings = pi.getSettings();
		}
		const result = readToggleSetting(rawSettings, feature);
		if (result.kind === "invalid-namespace" || result.kind === "invalid-value") {
			warnToggleSettingsOnce(state, ctx, result);
			return undefined;
		}
		return result.kind === "valid" ? result.value : undefined;
	};
}

export function rehydrateToggleStates(pi: ExtensionAPI, state: SchematicState, ctx: ExtensionContext, features: readonly ToggleFeature[]): void {
	const branch = ctx.sessionManager?.getBranch?.() ?? [];
	const getSettingsValue = createToggleSettingsReader(pi, state, ctx);
	for (const feature of features) {
		const wasEnabled = feature.isEnabled(state);
		const value = resolveToggleEnabled(
			feature,
			branch,
			(name) => pi.getFlag(name),
			() => getSettingsValue(feature),
		);
		feature.setEnabled(state, value);
		if (feature.rehydrateNudge(state, wasEnabled)) {
			state.toggleNudgesPending.add(feature.id);
		} else if (feature.clearPendingNudgeOnRehydrate === true && wasEnabled && !value) {
			state.toggleNudgesPending.delete(feature.id);
		}
	}
}
