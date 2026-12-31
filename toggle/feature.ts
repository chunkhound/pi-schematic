/**
 * Generic toggle contract for pi-schematic mode toggles.
 *
 * Leaf module: runtime imports are limited to leaf-safe helpers so
 * any consumer can import the contract without an import cycle.
 * Per-toggle behavior (nudge copy, labels, frontmatter notice, toggle
 * side effects) lives on each feature definition in this directory,
 * not in callers. Concrete features live in sibling modules; only
 * `registry.ts` aggregates them.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import { isRecord } from "../is-record.js";
import type { SchematicState } from "../state.js";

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
	/** Static model-visible effect while enabled; rendered in the modes prompt section. Never name slash commands. */
	modeEffect: string;
	nudge(s: SchematicState, ctx: ExtensionContext): string;
	rehydrateNudge(s: SchematicState, wasEnabled: boolean): boolean;
	clearPendingNudgeOnRehydrate?: boolean; // Opt-in: rehydrate may discard an unspent pending nudge; default preserves manual nudges.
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
	{ kind: "valid"; value: boolean } | { kind: "absent" } | { kind: "invalid-namespace" } | { kind: "invalid-value"; settingsKey: string };

/**
 * Read one toggle's settings value. Invalid = non-object `pi-schematic`
 * namespace or a present non-boolean per-key value.
 */
export function readToggleSetting(rawSettings: unknown, feature: ToggleFeature): ToggleSettingsResult {
	if (!isRecord(rawSettings)) {
		return { kind: "invalid-namespace" };
	}
	const ns: unknown = rawSettings["pi-schematic"];
	if (ns === undefined) {
		return { kind: "absent" };
	}
	if (!isRecord(ns)) {
		return { kind: "invalid-namespace" };
	}
	const value: unknown = ns[feature.settingsKey];
	if (value === undefined) {
		return { kind: "absent" };
	}
	return typeof value === "boolean" ? { kind: "valid", value } : { kind: "invalid-value", settingsKey: feature.settingsKey };
}
