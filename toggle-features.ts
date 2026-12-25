/**
 * Generic toggle lifecycle for pi-schematic mode toggles.
 *
 * Leaf module: runtime imports are limited to leaf-safe helpers so
 * `state.ts` can import the registry without an import cycle.
 * Per-toggle behavior (nudge copy, labels, frontmatter notice, toggle
 * side effects) lives on the feature definition, not in callers.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import { isHandoffEligible, normalizeContextPercent } from "./handoff/eligibility.js";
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
} from "./notifications.js";
import type { SchematicState } from "./state.js";

export interface ToggleFeature {
	id: string;
	flagName: string;
	flagEnabledValue: boolean;
	flagDescription: string;
	commandName: string;
	commandDescription: string;
	shortcut?: KeyId;
	settingsKey: string;
	frontmatterKey: string;
	defaultEnabled: boolean;
	isEnabled(s: SchematicState): boolean;
	setEnabled(s: SchematicState, v: boolean): void;
	labels: { enabled: string; disabled: string; status: string };
	nudge(s: SchematicState, ctx: ExtensionContext): string;
	rehydrateNudge(s: SchematicState, wasEnabled: boolean): boolean;
	frontmatterNotification?(enabled: boolean, commandRef: string): string;
	onToggle?(ctx: ExtensionContext, s: SchematicState, enabled: boolean, source: "manual" | "frontmatter"): void;
}

/** Persisted branch-entry type for a toggle. Derived, never stored on the feature. */
export function toggleEntryCustomType(id: string): string {
	return `pi-schematic-${id}`;
}

/** Custom-message type for a toggle nudge. Derived, never stored on the feature. */
export function toggleNudgeCustomType(id: string): string {
	return `${toggleEntryCustomType(id)}-nudge`;
}

/** TUI status-bar key for a toggle. Derived, never stored on the feature. */
export function toggleStatusKey(id: string): string {
	return toggleEntryCustomType(id);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reverse-scan the branch for the newest persisted entry of a toggle. */
export function findBranchToggleValue(branch: readonly unknown[], featureId: string): boolean | undefined {
	const customType = toggleEntryCustomType(featureId);
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry: unknown = branch[i];
		if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== customType) {
			continue;
		}
		return isRecord(entry.data) ? entry.data.enabled === true : false;
	}
	return undefined;
}

/**
 * Resolve initial enabled state: branch entry > flag > settings > default.
 * Callbacks are lazy — settings is read only on fallthrough, flag only when
 * the branch has no entry. A malformed branch entry resolves to false, never fallthrough.
 */
export function resolveToggleEnabled(
	feature: ToggleFeature,
	branch: readonly unknown[],
	getFlag: (name: string) => unknown,
	getSettingsValue: () => boolean | undefined,
): boolean {
	const branchValue = findBranchToggleValue(branch, feature.id);
	if (branchValue !== undefined) {
		return branchValue;
	}
	const flagValue = getFlag(feature.flagName);
	if (flagValue !== undefined) {
		return flagValue === feature.flagEnabledValue;
	}
	return getSettingsValue() ?? feature.defaultEnabled;
}

export type ToggleSettingsResult =
	| { kind: "valid"; value: boolean }
	| { kind: "absent" }
	| { kind: "invalid"; invalidKind: "namespace" }
	| { kind: "invalid"; invalidKind: "value"; settingsKey: string };

/**
 * Read one toggle's settings value. Invalid = non-object `pi-schematic`
 * namespace or a present non-boolean per-key value.
 */
export function readToggleSetting(rawSettings: unknown, feature: ToggleFeature): ToggleSettingsResult {
	if (!isRecord(rawSettings)) {
		return { kind: "invalid", invalidKind: "namespace" };
	}
	const ns: unknown = rawSettings["pi-schematic"];
	if (ns === undefined) {
		return { kind: "absent" };
	}
	if (!isRecord(ns)) {
		return { kind: "invalid", invalidKind: "namespace" };
	}
	const value: unknown = ns[feature.settingsKey];
	if (value === undefined) {
		return { kind: "absent" };
	}
	return typeof value === "boolean" ? { kind: "valid", value } : { kind: "invalid", invalidKind: "value", settingsKey: feature.settingsKey };
}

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
	nudge: readonlyNudge,
	rehydrateNudge: (s, wasEnabled) => s.readonlyEnabled || wasEnabled,
	frontmatterNotification: (enabled, commandRef) => buildReadonlyFrontmatterNotification(enabled, commandRef),
	onToggle: readonlyOnToggle,
};

export const toggleFeatures: readonly ToggleFeature[] = [readonlyFeature];
