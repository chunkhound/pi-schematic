/**
 * pi-schematic v2 — Extension factory.
 *
 * Wires together the three primitives:
 *   spawn     — delegate isolated work to child contexts
 *   notebook   — durable cross-context memory
 *   handoff   — deliberate task pivot via compaction
 *
 * Also registers:
 *   - watchdog (primacy-zone reminder and required-handoff enforcement)
 *   - prompt sections (context primer, current date, topic, model groups, notebook listing)
 *   - state reset on /new
 */

import type { ExtensionAPI, ExtensionContext, Skill } from "@earendil-works/pi-coding-agent";
import { DynamicBorder, isBashToolResult, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { Container, type SelectItem, SelectList, Text, type TUI } from "@earendil-works/pi-tui";
import { asPromise } from "./as-promise.js";
import { createState, invalidateHandoffState, resetState, type SchematicState } from "./state.js";
import { contextPrimerSection, currentDateSection } from "./system-prompt.js";
import { createPromptSectionRegistry, applyPromptSections } from "./prompt-sections.js";
import { notebookPagesSection, notebookTopicSection } from "./notebook/prompt.js";
import { modelGroupsSection } from "./model-groups/prompt.js";
import { buildAndRecordNudge, registerWatchdog } from "./watchdog.js";
import { registerNotebookTools } from "./notebook/tools.js";
import { ensureNotebookToolsActive, registerNotebookRehydration, reconstructNotebook } from "./notebook/rehydration.js";
import { registerNotebookTopicTool } from "./notebook/topic-tool.js";
import { setActiveNotebookTopic } from "./notebook/topic.js";
import { formatPageTuiPreview } from "./notebook/store.js";
import { openInPager, pagerRuntime, type ResolvedPager } from "./notebook/pager.js";
import { HANDOFF_TOOL_NAME, registerHandoffTool } from "./handoff/tool.js";
import { canPromoteBoundary, discardNonHumanBoundary, markBoundaryAdvisory, promoteBoundary } from "./readonly-boundary.js";
import { isHandoffEligible, normalizeContextPercent } from "./handoff/eligibility.js";
import { HANDOFF_REQUIRED_STATUS } from "./handoff/copy.js";
import { registerHandoffCommand } from "./handoff/command.js";
import { registerHandoffBoundary } from "./handoff/boundary.js";
import {
	READONLY_HANDOFF_BLOCK_REASON,
	READONLY_POWERSHELL_BLOCK_REASON,
	READONLY_WRITE_EDIT_BLOCK_REASON,
	buildModelFrontmatterAuthErrorNotification,
	buildModelFrontmatterErrorNotification,
	buildModelFrontmatterNotification,
	buildModelFrontmatterSetModelErrorNotification,
	buildStreamingModelSelectionBlockedNotification,
	buildToggleFrontmatterBlockedNotification,
	buildModelGroupErrorNotification,
	buildModelGroupNotification,
	buildModelGroupOverrideWarningNotification,
	buildModelGroupSetModelErrorNotification,
	buildThinkingFrontmatterNotification,
	buildReadonlyTopicBoundaryNotification,
} from "./notifications.js";
import { clampThinkingLevel, type Api, type Model, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { registerSpawnTool } from "./spawn/index.js";
import { registerModelGroupsCommand } from "./model-groups/command.js";
import { resolveSpawnModelRoute, SpawnRouteError } from "./model-groups/router.js";
import { registerModelGroupAutocomplete } from "./model-groups/autocomplete.js";
import { getEffectiveModelGroupNames } from "./model-groups/router.js";
import { createModelGroupsAccess, loadModelGroups, summarizeBootValidation, validateModelGroups } from "./model-groups/store.js";
import { escapeDisplayLabel } from "./model-groups/display.js";
import { productionConstraintRegistry } from "./model-groups/constraints/registry.js";
import { isUsableModel } from "./model-groups/availability.js";
import {
	cacheLookupCommandExplicitModel,
	cacheLookupCommandExplicitThinking,
	cacheLookupCommandIssue,
	cacheLookupCommandModelGroup,
	cacheLookupSkillExplicitModel,
	cacheLookupSkillExplicitThinking,
	cacheLookupSkillIssue,
	cacheLookupSkillModelGroup,
	cacheLookupToggle,
	formatFrontmatterIssue,
	populateFromSkills,
	populatePromptCacheFromResolvedCommandsAndDirs,
	populateSkillCacheFromResolvedCommands,
	type FrontmatterIssue,
} from "./frontmatter-cache.js";
import { STATUS_KEY_HANDOFF, STATUS_KEY_TOPIC, WIDGET_KEY_WARNING, updateIndicators } from "./tui.js";
import { applyReadonlyBashGuard } from "./readonly-bash.js";
import { appendSandboxBlockNoticeToResult } from "./os-sandbox.js";
import {
	readToggleSetting,
	resolveToggleEnabled,
	toggleEntryCustomType,
	toggleFeatures,
	toggleNudgeCustomType,
	toggleStatusKey,
	type ToggleFeature,
	type ToggleSettingsResult,
} from "./toggle-features.js";

// ── Helpers ────────────────────────────────────────────────────────────

/**
 * Populate the frontmatter cache from loaded skills and prompt
 * commands/directories. Always called before toggle resolution so the cache
 * is fresh for the current input.
 */
function populateFrontmatterCache(
	state: SchematicState,
	ctx: ExtensionContext,
	pi: ExtensionAPI,
	skills: Skill[] | undefined,
	features: readonly ToggleFeature[],
): void {
	const commands = pi.getCommands();
	if (skills) {
		populateFromSkills(state, skills, features);
	} else {
		populateSkillCacheFromResolvedCommands(state, commands, features);
	}
	populatePromptCacheFromResolvedCommandsAndDirs(state, commands, ctx.cwd, ctx.isProjectTrusted(), features);
}

function isBuiltinToggleBypassCommand(name: string, features: readonly ToggleFeature[]): boolean {
	return name === "notebook" || name === "handoff" || features.some((feature) => feature.commandName === name);
}

interface PendingCommand {
	type: "skill" | "command";
	name: string;
}
interface ModelSelection {
	model: string | null;
	group: string | null;
	thinking: ModelThinkingLevel | null;
	issue: FrontmatterIssue | null;
}

const cacheResolver = {
	skill: {
		model: cacheLookupSkillExplicitModel,
		group: cacheLookupSkillModelGroup,
		thinking: cacheLookupSkillExplicitThinking,
		issue: cacheLookupSkillIssue,
	},
	command: {
		model: cacheLookupCommandExplicitModel,
		group: cacheLookupCommandModelGroup,
		thinking: cacheLookupCommandExplicitThinking,
		issue: cacheLookupCommandIssue,
	},
};

function resolveModelSelection(state: SchematicState, pending: PendingCommand): ModelSelection {
	const resolver = cacheResolver[pending.type];
	return {
		model: resolver.model(state, pending.name),
		group: resolver.group(state, pending.name),
		thinking: resolver.thinking(state, pending.name),
		issue: resolver.issue(state, pending.name),
	};
}

function hasModelSelection(selection: ModelSelection): boolean {
	return selection.model !== null || selection.group !== null || selection.thinking !== null;
}

function formatCommandRef(command: PendingCommand): string {
	return command.type === "skill" ? `/skill:${command.name}` : `/${command.name}`;
}

function recordFrontmatterIssue(
	ctx: ExtensionContext,
	pi: ExtensionAPI,
	command: PendingCommand,
	issue: FrontmatterIssue,
	features: readonly ToggleFeature[] = toggleFeatures,
): void {
	pi.appendEntry("pi-schematic-frontmatter-issue", { name: command.name, type: command.type, issue });
	if (ctx.hasUI) {
		ctx.ui.notify(formatFrontmatterIssue(formatCommandRef(command), issue, features), "warning");
	}
}

// Parallel deferred queues must assign each cache issue to one reporter.
function isToggleFrontmatterIssue(issue: FrontmatterIssue): boolean {
	return issue.kind === "invalid-toggle-value" || issue.kind === "malformed-frontmatter" || issue.kind === "unreadable-file";
}

// Reload recreates factory state but not the session branch, so the once-per-session settings warning marks the branch.
const SETTINGS_WARNING_ENTRY_TYPE = "pi-schematic-settings-warning";

function hasSettingsWarningEntry(ctx: ExtensionContext): boolean {
	return ctx.sessionManager.getBranch().some((entry) => entry.type === "custom" && entry.customType === SETTINGS_WARNING_ENTRY_TYPE);
}

// Non-queued input never reaches the drain, so its toggle issue is reported at input time.
function reportToggleFrontmatterIssue(
	ctx: ExtensionContext,
	pi: ExtensionAPI,
	command: PendingCommand,
	selection: Pick<ModelSelection, "issue">,
	features: readonly ToggleFeature[],
): void {
	if (selection.issue && isToggleFrontmatterIssue(selection.issue)) {
		recordFrontmatterIssue(ctx, pi, command, selection.issue, features);
	}
}

// Single changed-toggle operation: state, feature hook, nudge arming, persistence.
// Source-specific notices and indicator timing stay in callers.
function applyToggleChange(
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

function applyFeatureIntents(
	state: SchematicState,
	ctx: ExtensionContext,
	pi: ExtensionAPI,
	pendingCommand: PendingCommand,
	resolved: Set<string>,
	features: readonly ToggleFeature[],
): void {
	for (const feature of features) {
		if (resolved.has(feature.id)) {
			continue;
		}
		const intent = cacheLookupToggle(state, pendingCommand.type, pendingCommand.name, feature.id);
		if (intent === null) {
			continue;
		}
		resolved.add(feature.id);
		if (intent === feature.isEnabled(state)) {
			continue;
		}
		applyToggleChange(state, ctx, pi, feature, intent, "frontmatter");
		if (feature.frontmatterNotification) {
			ctx.ui.notify(feature.frontmatterNotification(intent, formatCommandRef(pendingCommand)), "info");
		}
	}
}

// Drain all deferred intents: first non-null intent per feature wins this drain.
// Prompt intents trust the populated cache: standard-directory prompts are admitted,
// names shadowed by non-prompts are excluded (frontmatter-cache.ts blockedNames/precedence).
function drainToggleIntents(state: SchematicState, ctx: ExtensionContext, pi: ExtensionAPI, features: readonly ToggleFeature[]): void {
	const resolved = new Set<string>();
	const reportedIssueFiles = new Set<string>();
	while (state.pendingToggleCommands.length > 0) {
		const pendingCommand = state.pendingToggleCommands.shift();
		if (!pendingCommand) {
			return;
		}
		const issue = pendingCommand.type === "skill" ? cacheLookupSkillIssue(state, pendingCommand.name) : cacheLookupCommandIssue(state, pendingCommand.name);
		if (issue && isToggleFrontmatterIssue(issue) && !reportedIssueFiles.has(issue.filePath)) {
			reportedIssueFiles.add(issue.filePath);
			recordFrontmatterIssue(ctx, pi, pendingCommand, issue, features);
		}
		applyFeatureIntents(state, ctx, pi, pendingCommand, resolved, features);
	}
}

/**
 * Consume any deferred toggle intents recorded by the `input` handler.
 * Must be called after `populateFrontmatterCache` so the cache is populated.
 */
function consumePendingToggleCommands(state: SchematicState, ctx: ExtensionContext, pi: ExtensionAPI, features: readonly ToggleFeature[]): void {
	// Toggles are TUI-only features. Headless/RPC sessions must not inherit a
	// queued slash-command intent from some earlier interactive input source, so
	// drop any deferred intents here instead of letting them mutate headless runs.
	if (!ctx.hasUI) {
		state.pendingToggleCommands.length = 0;
		return;
	}

	drainToggleIntents(state, ctx, pi, features);
}

async function safeSetModel(pi: ExtensionAPI, model: Model<Api>, onError: () => void): Promise<boolean> {
	try {
		if (await pi.setModel(model)) {
			return true;
		}
	} catch {
		// Pi can reject after its configured-auth check succeeds.
	}
	onError();
	return false;
}

async function preflightModelSelection(
	state: SchematicState,
	ctx: ExtensionContext,
	pi: ExtensionAPI,
	pending: PendingCommand,
	selection = resolveModelSelection(state, pending),
): Promise<boolean> {
	if (!ctx.hasUI || !ctx.model) {
		return false;
	}
	if (selection.issue && !isToggleFrontmatterIssue(selection.issue)) {
		recordFrontmatterIssue(ctx, pi, pending, selection.issue);
	}
	const commandRef = formatCommandRef(pending);
	if (selection.model !== null) {
		return handleExplicitModelFrontmatter(ctx, pi, selection, selection.model, commandRef);
	}
	if (selection.group !== null) {
		return handleModelGroupFrontmatter(state, ctx, pi, selection, selection.group, commandRef, ctx.model);
	}
	if (selection.thinking !== null) {
		return handleThinkingOnlyFrontmatter(ctx, pi, selection.thinking, commandRef, ctx.model);
	}
	return false;
}

function splitModelId(raw: string): { provider: string; modelId: string } {
	const idx = raw.indexOf("/");
	return { provider: raw.slice(0, idx), modelId: raw.slice(idx + 1) };
}

function findExplicitModel(ctx: ExtensionContext, raw: string, commandRef: string): Model<Api> | null {
	const { provider, modelId } = splitModelId(raw);
	const model = ctx.modelRegistry.find(provider, modelId);
	if (!model) {
		ctx.ui.notify(buildModelFrontmatterErrorNotification(provider, modelId, commandRef, "not found in registry"), "error");
		return null;
	}
	if (isUsableModel(ctx.modelRegistry, model)) {
		return model;
	}
	ctx.ui.notify(buildModelFrontmatterAuthErrorNotification(provider, modelId, commandRef), "error");
	return null;
}

function recordExplicitModelSwitch(ctx: ExtensionContext, pi: ExtensionAPI, modelRef: string, thinking: ModelThinkingLevel | null, commandRef: string): void {
	const { provider, modelId } = splitModelId(modelRef);
	if (thinking) {
		pi.setThinkingLevel(thinking);
	}
	ctx.ui.notify(buildModelFrontmatterNotification(provider, modelId, commandRef), "info");
	pi.appendEntry("pi-schematic-model-switch", { command: commandRef, provider, modelId, thinking });
}

async function handleExplicitModelFrontmatter(
	ctx: ExtensionContext,
	pi: ExtensionAPI,
	selection: Pick<ModelSelection, "group" | "thinking">,
	modelRef: string,
	commandRef: string,
): Promise<boolean> {
	if (selection.group !== null) {
		ctx.ui.notify(buildModelGroupOverrideWarningNotification(selection.group, commandRef), "warning");
	}
	const model = findExplicitModel(ctx, modelRef, commandRef);
	if (!model) {
		return true;
	}
	const notifyError = () => {
		const { provider, modelId } = splitModelId(modelRef);
		ctx.ui.notify(buildModelFrontmatterSetModelErrorNotification(provider, modelId, commandRef), "error");
	};
	if (!(await safeSetModel(pi, model, notifyError))) {
		return true;
	}
	const thinking = selection.thinking ? clampThinkingLevel(model, selection.thinking) : null;
	recordExplicitModelSwitch(ctx, pi, modelRef, thinking, commandRef);
	return false;
}

type ModelRoute = ReturnType<typeof resolveSpawnModelRoute>;

function unknownGroupDetail(state: SchematicState, groupName: string): string {
	const names = getEffectiveModelGroupNames(state.modelGroups.groups);
	const hint = names.length > 5 ? " Run /model-groups to see all available groups." : names.length > 0 ? ` Available groups: ${names.join(", ")}.` : "";
	return `Model Group '${groupName}' is not defined.${hint}`;
}

function recordModelGroupSwitch(
	ctx: ExtensionContext,
	pi: ExtensionAPI,
	route: Exclude<ModelRoute, { status: "unknown-fallback" }>,
	groupName: string,
	thinking: ModelThinkingLevel,
	commandRef: string,
): void {
	pi.setThinkingLevel(thinking);
	ctx.ui.notify(buildModelGroupNotification(groupName, route.provider, route.modelId, commandRef), "info");
	pi.appendEntry("pi-schematic-model-group-switch", {
		command: commandRef,
		groupName,
		provider: route.provider,
		modelId: route.modelId,
		thinking,
	});
}

async function applyModelGroupRoute(
	ctx: ExtensionContext,
	pi: ExtensionAPI,
	route: Exclude<ModelRoute, { status: "unknown-fallback" }>,
	selection: Pick<ModelSelection, "thinking">,
	groupName: string,
	commandRef: string,
): Promise<boolean> {
	const onError = () => {
		ctx.ui.notify(buildModelGroupSetModelErrorNotification(groupName, route.provider, route.modelId, commandRef), "error");
	};
	if (!(await safeSetModel(pi, route.model, onError))) {
		return true;
	}
	const thinking = selection.thinking ? clampThinkingLevel(route.model, selection.thinking) : route.thinking;
	recordModelGroupSwitch(ctx, pi, route, groupName, thinking, commandRef);
	return false;
}

function resolveModelGroupRoute(state: SchematicState, ctx: ExtensionContext, pi: ExtensionAPI, groupName: string, currentModel: Model<Api>): ModelRoute {
	return resolveSpawnModelRoute({
		requestedGroup: groupName,
		groups: state.modelGroups.groups,
		parentModel: currentModel,
		parentThinking: pi.getThinkingLevel(),
		modelRegistry: ctx.modelRegistry,
	});
}

async function handleModelGroupFrontmatter(
	state: SchematicState,
	ctx: ExtensionContext,
	pi: ExtensionAPI,
	selection: Pick<ModelSelection, "thinking">,
	groupName: string,
	commandRef: string,
	currentModel: Model<Api>,
): Promise<boolean> {
	try {
		const route = resolveModelGroupRoute(state, ctx, pi, groupName, currentModel);
		if (route.status !== "unknown-fallback") {
			return await applyModelGroupRoute(ctx, pi, route, selection, groupName, commandRef);
		}
		const detail = unknownGroupDetail(state, groupName);
		ctx.ui.notify(buildModelGroupErrorNotification(groupName, commandRef, detail), "error");
		return true;
	} catch (error) {
		if (!(error instanceof SpawnRouteError)) {
			throw error;
		}
		ctx.ui.notify(buildModelGroupErrorNotification(groupName, commandRef, error.message), "error");
		return true;
	}
}

function handleThinkingOnlyFrontmatter(
	ctx: ExtensionContext,
	pi: ExtensionAPI,
	explicitThinking: ModelThinkingLevel,
	commandRef: string,
	currentModel: Model<Api>,
): boolean {
	const thinking = clampThinkingLevel(currentModel, explicitThinking);
	pi.setThinkingLevel(thinking);
	ctx.ui.notify(buildThinkingFrontmatterNotification(thinking, commandRef), "info");
	pi.appendEntry("pi-schematic-thinking-change", { command: commandRef, thinking });
	return false;
}

function findToggleFrontmatterFeature(state: SchematicState, pending: PendingCommand, features: readonly ToggleFeature[]): ToggleFeature | undefined {
	return features.find((feature) => cacheLookupToggle(state, pending.type, pending.name, feature.id) !== null);
}

function blockToggleFrontmatter(ctx: ExtensionContext, state: SchematicState, pending: PendingCommand, features: readonly ToggleFeature[]): boolean {
	const toggle = findToggleFrontmatterFeature(state, pending, features);
	if (!toggle) {
		return false;
	}
	ctx.ui.notify(buildToggleFrontmatterBlockedNotification(formatCommandRef(pending), toggle.frontmatterKey), "warning");
	return true;
}

function blockStreamingFrontmatter(
	ctx: ExtensionContext,
	state: SchematicState,
	pending: PendingCommand,
	selection: ModelSelection,
	streamingBehavior: "steer" | "followUp" | undefined,
	features: readonly ToggleFeature[],
): boolean {
	// Busy/idle input without streamingBehavior is handled by the caller guard above.
	if (!streamingBehavior) {
		return false;
	}
	if (hasModelSelection(selection)) {
		ctx.ui.notify(buildStreamingModelSelectionBlockedNotification(formatCommandRef(pending)), "warning");
		return true;
	}
	return blockToggleFrontmatter(ctx, state, pending, features);
}

function refreshModelGroupsState(state: SchematicState, ctx: ExtensionContext) {
	state.modelGroups.groups = [];
	state.modelGroups.validation = null;
	if (!ctx.cwd || !ctx.modelRegistry) {
		return null;
	}
	const loadedModelGroups = loadModelGroups(createModelGroupsAccess(ctx.cwd, ctx.isProjectTrusted()));
	const resolvedModelGroups = validateModelGroups(loadedModelGroups, ctx.modelRegistry);
	state.modelGroups.groups = resolvedModelGroups;
	state.modelGroups.validation = { groups: resolvedModelGroups, loadIssues: loadedModelGroups.issues };
	return state.modelGroups.validation;
}

// Pi has no extension API to suspend the TUI, so the "pager" result carries
// custom()'s handle for openInPager, which runs after done() closes the list.
// It is Pi's long-lived TUI reference, so it stays valid past done().
type NotebookListResult = { action: "pager"; name: string; body: string; tui: TUI; pager: ResolvedPager } | { action: "reopen"; name: string } | undefined;

/** Shows the /notebook page list once, preselecting lastSelectedName; undefined means the list was closed. */
function openNotebookList(
	ctx: ExtensionContext,
	state: SchematicState,
	pager: ResolvedPager | undefined,
	lastSelectedName: string | undefined,
): Promise<NotebookListResult> {
	return ctx.ui.custom<NotebookListResult>((tui, theme, _kb, done) => {
		const container = new Container();

		container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
		container.addChild(new Text(theme.fg("accent", theme.bold(` Notebook (${state.notebookPages.size} pages) `)), 1, 0));

		const entries = Array.from(state.notebookPages.entries()).sort(([a], [b]) => a.localeCompare(b));
		let selectList: SelectList | undefined;
		let previewName: string | undefined;
		let finished = false;

		if (entries.length === 0) {
			container.addChild(new Text(theme.fg("dim", " (empty) — use notebook_write to create pages"), 1, 0));
		} else {
			const items: SelectItem[] = entries.map(([name, content]) => ({
				value: name,
				label: name,
				description: formatPageTuiPreview(content, state.clippedPages.has(name)),
			}));

			selectList = new SelectList(items, Math.min(items.length, 10), {
				selectedPrefix: (t) => theme.fg("accent", t),
				selectedText: (t) => theme.fg("accent", t),
				description: (t) => theme.fg("muted", t),
				scrollInfo: (t) => theme.fg("dim", t),
				noMatch: (t) => theme.fg("warning", t),
			});
			if (lastSelectedName !== undefined) {
				const idx = items.findIndex((it) => it.value === lastSelectedName);
				if (idx >= 0) {
					selectList.setSelectedIndex(idx);
				}
			}
			selectList.onSelect = ({ value }) => {
				const body = state.notebookPages.get(value);
				// A handoff discard can apply while the list is open (the cut completes during the agent run).
				if (body === undefined) {
					finished = true;
					done({ action: "reopen", name: value });
					return;
				}
				// Prefer a real pager when available; else fall back to a
				// truncated inline preview.
				if (pager) {
					finished = true;
					done({ action: "pager", name: value, body, tui, pager });
					return;
				}
				container.clear();
				container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
				container.addChild(new Text(theme.fg("accent", theme.bold(` ${value} `)), 1, 0));
				const truncated = body.length > 500;
				container.addChild(new Text(theme.fg("toolOutput", truncated ? body.slice(0, 500) : body), 1, 0));
				if (truncated) {
					container.addChild(new Text(theme.fg("dim", " ... set $PI_PAGER to a full-screen pager (e.g. less) to view the full page "), 1, 0));
				}
				container.addChild(new Text(theme.fg("dim", " any key back "), 1, 0));
				container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
				previewName = value;
				selectList = undefined;
				tui.requestRender();
			};
			selectList.onCancel = () => {
				if (finished) {
					return;
				}
				finished = true;
				done(undefined);
			};
			container.addChild(selectList);
		}

		container.addChild(new Text(theme.fg("dim", entries.length === 0 ? " esc close " : " \u2191\u2195 navigate \u2022 enter view \u2022 esc close "), 1, 0));
		container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));

		return {
			render: (w) => container.render(w),
			invalidate: () => {
				container.invalidate();
			},
			handleInput: (data) => {
				if (finished) {
					return;
				}
				if (!selectList) {
					// Any key leaves the inline preview (back to the list) or the empty notebook.
					finished = true;
					done(previewName === undefined ? undefined : { action: "reopen", name: previewName });
					return;
				}
				selectList.handleInput(data);
				// Conservative: always repaint after key input.
				// SelectList.handleInput returns void in the current API,
				// so we can't conditionally skip — the cost is negligible.
				tui.requestRender();
			},
		};
	});
}

export default function (pi: ExtensionAPI, features: readonly ToggleFeature[] = toggleFeatures): void {
	const state: SchematicState = createState();

	// ── Register all tools ──────────────────────────────────────────
	registerNotebookTools(pi, state);
	registerNotebookTopicTool(pi, state);
	registerHandoffTool(pi, state);
	registerSpawnTool(pi, state);

	// ── Register event handlers ─────────────────────────────────────
	// Handoff boundary first. Its failure path resets toolCalled before the
	// watchdog's agent_settled handler counts the attempt, and the watchdog counts
	// only once toolCalled is reset. Its tool_call refusal of a handoff that
	// shares a message with other calls precedes the readonly block.
	registerHandoffBoundary(pi, state, features);
	registerWatchdog(pi, state);
	registerNotebookRehydration(pi, state);

	// ── Register commands ───────────────────────────────────────────
	registerHandoffCommand(pi, state);
	registerModelGroupsCommand(pi, state);

	// ── Register prompt sections (render order = registration order) ──
	const promptSections = createPromptSectionRegistry();
	promptSections.register(contextPrimerSection());
	promptSections.register(currentDateSection());
	promptSections.register(notebookTopicSection(state));
	promptSections.register(modelGroupsSection(state, productionConstraintRegistry));
	promptSections.register(notebookPagesSection(state));

	// ── Toggle features ─────────────────────────────────────────────
	function toggleFeature(feature: ToggleFeature, ctx: ExtensionContext): void {
		if (!ctx.hasUI) {
			return;
		} // Toggle is a UI-only command, no-op in headless.
		const enabled = !feature.isEnabled(state);
		applyToggleChange(state, ctx, pi, feature, enabled, "manual");
		updateIndicators(ctx, state, features);
		ctx.ui.notify(enabled ? feature.labels.enabled : feature.labels.disabled, "info");
	}

	for (const feature of features) {
		pi.registerFlag(feature.flagName, {
			description: feature.flagDescription,
			type: "boolean",
		});
		pi.registerCommand(feature.commandName, {
			description: feature.commandDescription,
			handler: (_args, ctx) =>
				asPromise(() => {
					toggleFeature(feature, ctx);
				}),
		});
		if (feature.shortcut) {
			pi.registerShortcut(feature.shortcut, {
				description: `Toggle ${feature.id} mode`,
				// pi wraps the result in Promise.resolve(...).catch, which a synchronous throw would escape.
				handler: (ctx) =>
					asPromise(() => {
						if (ctx.isIdle()) {
							toggleFeature(feature, ctx);
						}
					}),
			});
		}
	}

	function warnToggleSettingsOnce(ctx: ExtensionContext, result: Extract<ToggleSettingsResult, { kind: "invalid" }>): void {
		if (state.settingsWarned || hasSettingsWarningEntry(ctx)) {
			state.settingsWarned = true;
			return;
		}
		state.settingsWarned = true;
		pi.appendEntry(SETTINGS_WARNING_ENTRY_TYPE, { invalidKind: result.invalidKind });
		if (ctx.hasUI) {
			const detail = result.invalidKind === "value" ? `\`pi-schematic.${result.settingsKey}\` must be a boolean` : "expected an object with boolean values";
			ctx.ui.notify(`Invalid pi-schematic settings ignored: ${detail}.`, "warning");
		}
	}

	// Settings read lazily once, only on fallthrough to settings for a feature.
	function createToggleSettingsReader(ctx: ExtensionContext): (feature: ToggleFeature) => boolean | undefined {
		let rawSettings: unknown;
		let settingsRead = false;
		return (feature) => {
			if (!settingsRead) {
				settingsRead = true;
				rawSettings = pi.getSettings();
			}
			const result = readToggleSetting(rawSettings, feature);
			if (result.kind === "invalid") {
				warnToggleSettingsOnce(ctx, result);
				return undefined;
			}
			return result.kind === "valid" ? result.value : undefined;
		};
	}

	function rehydrateToggleStates(ctx: ExtensionContext): void {
		const branch = ctx.sessionManager?.getBranch?.() ?? [];
		const getSettingsValue = createToggleSettingsReader(ctx);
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
			}
		}
	}

	// ── Readonly: tool_call blocking ────────────────────────────────
	pi.on("tool_call", (event, ctx) => {
		// ── Readonly mode ───────────────────────────────────────────
		// Guardrail for a coding agent (not a security boundary):
		// write/edit/powershell stay in the tool list but are blocked at call
		// time. handoff is also blocked unless pendingRequestedHandoff has
		// activated a narrow temporary bypass for this session's required pivot.
		// That sticky state is created by explicit /handoff or by an eligible
		// readonly human topic boundary. Keeping tools advertised
		// avoids context-cache invalidation from tools disappearing mid-session.
		// Children use the opposite approach (remove from tool list entirely)
		// because they start with a fresh context — see spawn/index.ts.
		if (!state.readonlyEnabled) {
			return;
		}

		if (event.toolName === "write" || event.toolName === "edit") {
			return {
				block: true as const,
				reason: READONLY_WRITE_EDIT_BLOCK_REASON,
			};
		}

		if (event.toolName === "powershell") {
			return {
				block: true as const,
				reason: READONLY_POWERSHELL_BLOCK_REASON,
			};
		}

		if (event.toolName === HANDOFF_TOOL_NAME && !state.pendingRequestedHandoff) {
			return {
				block: true as const,
				reason: READONLY_HANDOFF_BLOCK_REASON,
			};
		}

		if (isToolCallEventType("bash", event)) {
			const result = applyReadonlyBashGuard(event.input.command, ctx.cwd);
			if (result.action === "block") {
				return { block: true as const, reason: result.reason };
			}
			if (result.action === "sandbox") {
				// Mutate input.command in-place — SDK has no transform return type.
				// Other tool_call hooks will see the sandbox-wrapped command.
				event.input.command = result.sandboxedCommand;
				state.sandboxedBashCallIds.add(event.toolCallId);
			}
		}
	});

	// The sandbox wrapper passes the command's output through unchanged, so the
	// block is reported here, on the failed result of a sandboxed call.
	pi.on("tool_result", (event) => {
		if (!isBashToolResult(event)) {
			return;
		}
		const wasSandboxed = state.sandboxedBashCallIds.delete(event.toolCallId);
		if (!wasSandboxed) {
			return;
		}
		return appendSandboxBlockNoticeToResult(event);
	});

	// ── Preflight model-selection frontmatter before slash-command expansion ──
	pi.on("input", async (event, ctx) => {
		// Extension-sourced steer/followUp text and headless sessions must not
		// mutate the interactive frontmatter state.
		if (!ctx.hasUI || event.source === "extension") {
			return { action: "continue" };
		}

		const skillName = /^\/skill:([^\s]+)/.exec(event.text)?.[1];
		const commandName = /^\/([^\s]+)/.exec(event.text)?.[1];
		if (commandName === undefined) {
			return { action: "continue" };
		}
		const pending = skillName !== undefined ? { type: "skill" as const, name: skillName } : { type: "command" as const, name: commandName };

		const commands = pi.getCommands();
		if (pending.type === "command" && isBuiltinToggleBypassCommand(pending.name, features)) {
			return { action: "continue" };
		}
		if (pending.type === "command" && commands.some((command) => command.name === pending.name && command.source !== "prompt")) {
			return { action: "continue" };
		}

		// Command metadata is already available at input time. This prevents a
		// failed selection from reaching Pi's expansion/agent-start lifecycle.
		populateFrontmatterCache(state, ctx, pi, undefined, features);
		refreshModelGroupsState(state, ctx);

		const selection = resolveModelSelection(state, pending);
		// Busy without streamingBehavior: Pi throws after input handlers, so a
		// valid toggle must not reach preflight or the queue; let Pi reject it.
		if (event.streamingBehavior === undefined && !ctx.isIdle() && findToggleFrontmatterFeature(state, pending, features)) {
			reportToggleFrontmatterIssue(ctx, pi, pending, selection, features);
			// Busy guard bypasses preflight, its sole non-toggle recorder; mirror it without applying model selection.
			if (selection.issue && !isToggleFrontmatterIssue(selection.issue)) {
				recordFrontmatterIssue(ctx, pi, pending, selection.issue, features);
			}
			return { action: "continue" };
		}
		if (blockStreamingFrontmatter(ctx, state, pending, selection, event.streamingBehavior, features)) {
			return { action: "handled" };
		}
		if (await preflightModelSelection(state, ctx, pi, pending, selection)) {
			return { action: "handled" };
		}

		// Idle toggles remain deferred: authority resolves with Pi's final skill
		// metadata in before_agent_start. Busy/streaming input must not defer:
		// Pi may reject or steer it, and a name-only queue entry would resolve
		// against frontmatter edited after this input. Preflight skips toggle
		// issues and no drain runs on this path, so report them here.
		if (event.streamingBehavior === undefined && ctx.isIdle()) {
			state.pendingToggleCommands.push(pending);
		} else {
			reportToggleFrontmatterIssue(ctx, pi, pending, selection, features);
		}
		return { action: "continue" };
	});

	// ── /notebook command — interactive page selector ────────────────
	pi.registerCommand("notebook", {
		description: "Select a notebook page to view, or set the active notebook topic with /notebook <topic>",
		handler: async (args, ctx) => {
			const topicArg = args.trim();
			if (topicArg) {
				const result = setActiveNotebookTopic(state, topicArg, "human");
				if (ctx.hasUI) {
					const message = result.boundaryHint
						? state.readonlyEnabled
							? buildReadonlyTopicBoundaryNotification(result.boundaryHint.from, result.boundaryHint.to)
							: `Active notebook topic changed: ${result.boundaryHint.from} → ${result.boundaryHint.to}. This is a likely task boundary; handoff is recommended before continuing.`
						: `Active notebook topic: ${result.current}`;
					ctx.ui.notify(message, result.boundaryHint ? "warning" : "info");
				}
				updateIndicators(ctx, state, features);
				return;
			}
			if (!ctx.hasUI) {
				return;
			}

			let lastSelectedName: string | undefined;
			// Resolve once per /notebook so onSelect doesn't run `command -v less` on every Enter.
			const pager = pagerRuntime.resolvePager();
			for (
				let result = await openNotebookList(ctx, state, pager, lastSelectedName);
				result !== undefined;
				result = await openNotebookList(ctx, state, pager, lastSelectedName)
			) {
				lastSelectedName = result.name;
				if (result.action === "pager") {
					const err = await openInPager(result.tui, result.body, result.pager);
					if (err) {
						ctx.ui.notify(`pager failed: ${err.message}`, "warning");
					}
				}
			}
		},
	});

	// ── before_agent_start: resolve deferred toggles, then write prompt sections ──
	pi.on("before_agent_start", (event, ctx: ExtensionContext) => {
		if (state.pendingToggleCommands.length > 0) {
			populateFrontmatterCache(state, ctx, pi, event.systemPromptOptions.skills, features);
		}
		consumePendingToggleCommands(state, ctx, pi, features);

		// Update TUI indicators before each user-prompt agent run
		updateIndicators(ctx, state, features);
		refreshModelGroupsState(state, ctx);

		// After refreshModelGroupsState: schematic_model_groups renders from that snapshot.
		return applyPromptSections(event, promptSections.render());
	});

	// ── context: inject toggle-on/toggle-off readonly state + watchdog nudge ──
	// Readonly visibility comes from two channels:
	//   1. toggle-nudge: injected once on mode change (context hook)
	//   2. tool-call blocking errors (tool_call handler)
	// The watchdog nudge is suppressed while readonly is active unless a
	// handoff is pending. pendingRequestedHandoff is created by explicit
	// /handoff or by an eligible human topic boundary. Ineligible boundaries
	// remain advisory, so the guardrail never mandates an impossible handoff.
	pi.on("context", (event, ctx: ExtensionContext) => {
		const usage = ctx.getContextUsage();
		const percent = normalizeContextPercent(usage?.percent);
		state.lastContextPercent = percent;

		// Snapshot pending toggle nudges once per request, in registration order.
		const toggleNudgeMsgs: { role: "custom"; customType: string; content: string; display: boolean; timestamp: number }[] = [];
		for (const f of features) {
			if (!state.toggleNudgesPending.has(f.id)) {
				continue;
			}
			state.toggleNudgesPending.delete(f.id);
			toggleNudgeMsgs.push({
				role: "custom",
				customType: toggleNudgeCustomType(f.id),
				content: f.nudge(state, ctx),
				display: false,
				timestamp: Date.now(),
			});
		}
		const appendToggleNudges = () => (toggleNudgeMsgs.length > 0 ? { messages: [...event.messages, ...toggleNudgeMsgs] } : undefined);

		// In readonly mode, an eligible human topic boundary is equivalent to /handoff:
		// create the same sticky bypass contract only when compaction can proceed.
		// Without an eligible boundary or pending handoff, suppress the watchdog entirely
		// — readonly visibility comes from the toggle-nudge and tool-call blocking
		// errors, not from repeated advisory watchdog text.
		let retainIneligibleHumanBoundary = false;
		if (state.readonlyEnabled && !state.pendingRequestedHandoff) {
			if (discardNonHumanBoundary(state)) {
				state.lastWatchdogBand = null;
				return appendToggleNudges();
			}
			if (state.pendingTopicBoundaryHint) {
				if (canPromoteBoundary(state, usage)) {
					promoteBoundary(state, ctx);
				} else if (markBoundaryAdvisory(state)) {
					retainIneligibleHumanBoundary = true;
				} else {
					// Already advised; boundary guidance stays advisory until eligible.
					return appendToggleNudges();
				}
			} else {
				// Readonly active, no boundary hint, no pending handoff — suppress watchdog.
				state.lastWatchdogBand = null;
				return appendToggleNudges();
			}
		}

		const mustEnforceRequestedHandoff = state.pendingRequestedHandoff !== null;
		if (state.pendingRequestedHandoff && !state.pendingRequestedHandoff.toolCalled && isHandoffEligible(usage) && ctx.hasUI && ctx.ui.theme) {
			ctx.ui.setStatus(STATUS_KEY_HANDOFF, ctx.ui.theme.fg("accent", HANDOFF_REQUIRED_STATUS));
		}

		// Below primacy-zone threshold (~30%), skip watchdog unless a boundary
		// hint or a sticky user-requested handoff is pending — context is still
		// fresh enough that ordinary nudges add noise.
		if (!mustEnforceRequestedHandoff && !state.pendingTopicBoundaryHint) {
			if (percent === null || percent < 30) {
				state.lastWatchdogBand = null;
				return appendToggleNudges();
			}

			// Throttle: only nudge when crossing into a higher context-percentage band.
			// Bands: null (<30), 0 (30-49), 1 (50-69), 2 (70+). This prevents nudging
			// every turn once past 30%.
			const band = percent < 50 ? 0 : percent < 70 ? 1 : 2;
			if (state.lastWatchdogBand !== null && band <= state.lastWatchdogBand) {
				return appendToggleNudges();
			}
			state.lastWatchdogBand = band;
		}

		const nudge = buildAndRecordNudge(state, percent, isHandoffEligible(usage));
		if (!retainIneligibleHumanBoundary) {
			state.pendingTopicBoundaryHint = null;
		}
		return {
			messages: [
				...event.messages,
				...toggleNudgeMsgs,
				{
					role: "custom",
					customType: "pi-schematic-watchdog",
					content: nudge,
					display: false,
					timestamp: Date.now(),
				},
			],
		};
	});

	// ── session_start: reset state + readonly rehydration + indicators ──
	pi.on("session_start", (event, ctx: ExtensionContext) => {
		// Every start, not only "new": resetState below runs only for /new.
		state.sandboxedBashCallIds.clear();
		if (event.reason === "new") {
			resetState(state, features);
			// Clear any stale TUI indicators from the previous session
			if (ctx.hasUI) {
				ctx.ui.setStatus(STATUS_KEY_HANDOFF, undefined);
				ctx.ui.setStatus(STATUS_KEY_TOPIC, undefined);
				for (const feature of features) {
					ctx.ui.setStatus(toggleStatusKey(feature.id), undefined);
				}
				ctx.ui.setWidget(WIDGET_KEY_WARNING, undefined);
			}
		}

		registerModelGroupAutocomplete(ctx, state);
		const validation = refreshModelGroupsState(state, ctx);
		if (validation && ctx.hasUI) {
			for (const issue of validation.loadIssues) {
				const sourcePath = escapeDisplayLabel(issue.sourcePath);
				const backupPath = issue.backupPath !== undefined && issue.backupPath !== "" ? escapeDisplayLabel(issue.backupPath) : undefined;
				const detail = escapeDisplayLabel(issue.message);
				const backupNote =
					issue.backupFailed === true
						? `; backup failed${backupPath !== undefined && backupPath !== "" ? ` (${backupPath})` : ""}, original file left untouched`
						: "";
				ctx.ui.notify(
					`Model Groups config ${issue.kind} in ${issue.scope} scope (${sourcePath}); using empty config for that scope${backupNote}; ${detail}`,
					"warning",
				);
			}
			const { unavailableCount, overrideCount, emptyModalityCount, staleModalityOverrideCount } = summarizeBootValidation(validation.groups);
			if (unavailableCount > 0 || overrideCount > 0 || emptyModalityCount > 0 || staleModalityOverrideCount > 0) {
				ctx.ui.notify(
					`Model Groups boot validation: ${unavailableCount} unavailable model references · ${overrideCount} project overrides · ${emptyModalityCount} groups with no common modalities · ${staleModalityOverrideCount} stale modality overrides`,
					"warning",
				);
			}
		}

		rehydrateToggleStates(ctx);
		updateIndicators(ctx, state, features);
	});

	// ── session_tree: invalidate branch-local handoff work, rehydrate the
	//    branch-scoped notebook state, then rehydrate toggles ──
	pi.on("session_tree", (_event, ctx: ExtensionContext) => {
		invalidateHandoffState(state);
		if (ctx.hasUI) {
			ctx.ui.setStatus(STATUS_KEY_HANDOFF, undefined);
		}
		// Notebook persistence is branch-scoped: pages, the committed epoch, and
		// the discard watermark follow the branch the user navigated to. Reconstruction
		// runs immediately after invalidation, so the watermark derived from the new
		// branch replaces the in-memory value before any retry could reuse a staged
		// epoch from the abandoned branch.
		reconstructNotebook(state, ctx.sessionManager?.getBranch?.() ?? []);
		ensureNotebookToolsActive(pi);
		rehydrateToggleStates(ctx);
		updateIndicators(ctx, state, features);
	});

	// ── update TUI indicators after each turn ───────────────────────
	pi.on("turn_end", (_event, ctx: ExtensionContext) => {
		updateIndicators(ctx, state, features);
	});
}
