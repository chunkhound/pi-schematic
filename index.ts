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
import { getReadonlyRestoration } from "./readonly-rehydration.js";
import { HANDOFF_REQUIRED_STATUS } from "./handoff/copy.js";
import { registerHandoffCommand } from "./handoff/command.js";
import { registerHandoffBoundary } from "./handoff/boundary.js";
import {
	READONLY_ACTIVE_SUMMARY,
	READONLY_COMMAND_DESCRIPTION,
	READONLY_DISABLED_SUMMARY,
	READONLY_ENABLED_STATUS,
	READONLY_HANDOFF_BLOCK_REASON,
	READONLY_HANDOFF_EXCEPTION_SUMMARY,
	READONLY_PENDING_HANDOFF_READONLY_OFF_NOTIFICATION,
	READONLY_PENDING_HANDOFF_READONLY_ON_NOTIFICATION,
	READONLY_POWERSHELL_BLOCK_REASON,
	READONLY_WRITE_EDIT_BLOCK_REASON,
	buildModelFrontmatterAuthErrorNotification,
	buildModelFrontmatterErrorNotification,
	buildModelFrontmatterNotification,
	buildModelFrontmatterSetModelErrorNotification,
	buildStreamingModelSelectionBlockedNotification,
	buildStreamingReadonlyFrontmatterBlockedNotification,
	buildModelGroupErrorNotification,
	buildModelGroupNotification,
	buildModelGroupOverrideWarningNotification,
	buildModelGroupSetModelErrorNotification,
	buildThinkingFrontmatterNotification,
	buildReadonlyDisabledContextSuffix,
	buildReadonlyFrontmatterNotification,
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
	cacheLookupCommand,
	cacheLookupCommandExplicitModel,
	cacheLookupCommandExplicitThinking,
	cacheLookupCommandIssue,
	cacheLookupCommandModelGroup,
	cacheLookupSkill,
	cacheLookupSkillExplicitModel,
	cacheLookupSkillExplicitThinking,
	cacheLookupSkillIssue,
	cacheLookupSkillModelGroup,
	formatFrontmatterIssue,
	populateFromSkills,
	populatePromptCacheFromResolvedCommandsAndDirs,
	populateSkillCacheFromResolvedCommands,
	type FrontmatterIssue,
} from "./frontmatter-cache.js";
import { STATUS_KEY_HANDOFF, STATUS_KEY_READONLY, STATUS_KEY_TOPIC, WIDGET_KEY_WARNING, updateIndicators } from "./tui.js";
import { decideReadonlyBashGuard } from "./readonly-bash.js";
import { appendSandboxBlockNoticeToResult } from "./os-sandbox.js";
import { bindPublicEvents, emitFacts, type PublicFact } from "./events.js";
import { emitHandoffRefused, handoffResetFacts } from "./handoff/events.js";
import { emitNotebookTopic, notebookRebuiltFact, topicSetOutcome } from "./notebook/events.js";
import { emitReadonlyBashGuard, emitReadonlyChange, emitReadonlyToolBlock, readonlyRestorationFact } from "./readonly-events.js";
import { frontmatterReporter, selectionFields, type FrontmatterReporter } from "./frontmatter-events.js";
import { modelGroupsLoadedFact } from "./model-groups/events.js";

// ── Helpers ────────────────────────────────────────────────────────────

/**
 * Populate the frontmatter cache from loaded skills and prompt
 * commands/directories. Always called before toggle resolution so the cache
 * is fresh for the current input.
 */
function populateFrontmatterCache(state: SchematicState, ctx: ExtensionContext, pi: ExtensionAPI, skills?: Skill[]): void {
	const commands = pi.getCommands();
	if (skills) {
		populateFromSkills(state, skills);
	} else {
		populateSkillCacheFromResolvedCommands(state, commands);
	}
	populatePromptCacheFromResolvedCommandsAndDirs(state, commands, ctx.cwd, ctx.isProjectTrusted());
}

const READONLY_BYPASS_COMMANDS = new Set(["readonly", "notebook", "handoff"]);

function isBuiltinReadonlyBypassCommand(name: string): boolean {
	return READONLY_BYPASS_COMMANDS.has(name);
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
		readonly: cacheLookupSkill,
		model: cacheLookupSkillExplicitModel,
		group: cacheLookupSkillModelGroup,
		thinking: cacheLookupSkillExplicitThinking,
		issue: cacheLookupSkillIssue,
	},
	command: {
		readonly: cacheLookupCommand,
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

function resolveReadonlySelection(state: SchematicState, pending: PendingCommand): boolean | null {
	return cacheResolver[pending.type].readonly(state, pending.name);
}

function formatCommandRef(command: PendingCommand): string {
	return command.type === "skill" ? `/skill:${command.name}` : `/${command.name}`;
}

function recordFrontmatterIssue(
	ctx: ExtensionContext,
	pi: ExtensionAPI,
	command: PendingCommand,
	issue: FrontmatterIssue,
	reporter: FrontmatterReporter,
): void {
	pi.appendEntry("pi-schematic-frontmatter-issue", { name: command.name, type: command.type, issue });
	if (ctx.hasUI) {
		ctx.ui.notify(formatFrontmatterIssue(formatCommandRef(command), issue), "warning");
	}
	reporter.invalid(issue);
}

// Parallel deferred queues must assign each cache issue to one reporter.
function isReadonlyFrontmatterIssue(issue: FrontmatterIssue): boolean {
	return issue.kind === "invalid-readonly-value" || issue.kind === "malformed-frontmatter" || issue.kind === "unreadable-file";
}

/**
 * Consume any deferred readonly toggle recorded by the `input` handler.
 * Must be called after `populateFrontmatterCache` so the cache is populated.
 */
function consumePendingReadonlyCommands(state: SchematicState, ctx: ExtensionContext, pi: ExtensionAPI): void {
	// Readonly is a TUI-only feature. Headless/RPC sessions must not inherit a
	// queued slash-command toggle from some earlier interactive input source, so
	// drop any deferred intents here instead of letting them mutate headless runs.
	if (!ctx.hasUI) {
		state.pendingReadonlyCommands.length = 0;
		return;
	}

	// Consume unknown/malformed queue entries until the first real readonly
	// decision so a stale no-op slash command cannot delay the next valid toggle.
	// Prompt commands may exist only on disk in Pi's standard prompt dirs, so
	// command lookups trust the populated prompt cache instead of re-gating on
	// the live registry here. Known non-prompt commands stay blocked because the
	// cache builder marks their names as shadowed and never loads fallback files.
	while (state.pendingReadonlyCommands.length > 0) {
		const pendingCommand = state.pendingReadonlyCommands.shift();
		if (!pendingCommand) {
			return;
		}

		const reporter = frontmatterReporter(state, ctx, pendingCommand.type);
		const readonly = pendingCommand.type === "skill" ? cacheLookupSkill(state, pendingCommand.name) : cacheLookupCommand(state, pendingCommand.name);
		if (readonly === null) {
			const issue = pendingCommand.type === "skill" ? cacheLookupSkillIssue(state, pendingCommand.name) : cacheLookupCommandIssue(state, pendingCommand.name);
			if (issue && isReadonlyFrontmatterIssue(issue)) {
				recordFrontmatterIssue(ctx, pi, pendingCommand, issue, reporter);
			}
			continue;
		}

		if (state.readonlyEnabled === readonly) {
			// The decision succeeded with the posture already equal: no change fact, but its application fact.
			reporter.appliedReadonly();
			return;
		}

		const previous = state.readonlyEnabled;
		state.readonlyEnabled = readonly;
		state.readonlyNudgePending = true;
		pi.appendEntry("pi-schematic-readonly", { enabled: readonly });

		const commandRef = formatCommandRef(pendingCommand);
		ctx.ui.notify(buildReadonlyFrontmatterNotification(readonly, commandRef), "info");
		// Contract §5: the actual readonly change, then the frontmatter readonly decision fact.
		emitReadonlyChange(state, ctx, "frontmatter", previous);
		reporter.appliedReadonly();
		return;
	}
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
	const reporter = frontmatterReporter(state, ctx, pending.type);
	if (selection.issue && !isReadonlyFrontmatterIssue(selection.issue)) {
		recordFrontmatterIssue(ctx, pi, pending, selection.issue, reporter);
	}
	const commandRef = formatCommandRef(pending);
	if (selection.model !== null) {
		return handleExplicitModelFrontmatter(ctx, pi, selection, selection.model, commandRef, reporter);
	}
	if (selection.group !== null) {
		return handleModelGroupFrontmatter(state, ctx, pi, selection, selection.group, commandRef, ctx.model, reporter);
	}
	if (selection.thinking !== null) {
		const thinking = handleThinkingOnlyFrontmatter(ctx, pi, selection.thinking, commandRef, ctx.model);
		reporter.appliedThinking();
		return thinking;
	}
	return false;
}

function splitModelId(raw: string): { provider: string; modelId: string } {
	const idx = raw.indexOf("/");
	return { provider: raw.slice(0, idx), modelId: raw.slice(idx + 1) };
}

/** The explicit model, or why it is unavailable: `missing` (not in the registry) or `unusable` (no configured auth). */
function findExplicitModel(ctx: ExtensionContext, raw: string, commandRef: string): Model<Api> | "missing" | "unusable" {
	const { provider, modelId } = splitModelId(raw);
	const model = ctx.modelRegistry.find(provider, modelId);
	if (!model) {
		ctx.ui.notify(buildModelFrontmatterErrorNotification(provider, modelId, commandRef, "not found in registry"), "error");
		return "missing";
	}
	if (isUsableModel(ctx.modelRegistry, model)) {
		return model;
	}
	ctx.ui.notify(buildModelFrontmatterAuthErrorNotification(provider, modelId, commandRef), "error");
	return "unusable";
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
	reporter: FrontmatterReporter,
): Promise<boolean> {
	if (selection.group !== null) {
		ctx.ui.notify(buildModelGroupOverrideWarningNotification(selection.group, commandRef), "warning");
	}
	// Explicit model wins: the shadowed group field is not addressed by this decision.
	const fields = selectionFields("model", selection.thinking);
	const { provider, modelId } = splitModelId(modelRef);
	const model = findExplicitModel(ctx, modelRef, commandRef);
	if (model === "missing" || model === "unusable") {
		// A model missing from the registry is no known configuration identifier; neither has a route failure reason.
		reporter.selectionFailed(fields, model === "missing" ? { status: "error" } : { status: "error", provider, modelId });
		return true;
	}
	const notifyError = () => {
		ctx.ui.notify(buildModelFrontmatterSetModelErrorNotification(provider, modelId, commandRef), "error");
	};
	if (!(await safeSetModel(pi, model, notifyError))) {
		reporter.selectionFailed(fields, { status: "error", provider, modelId }, "set_model_failed");
		return true;
	}
	const thinking = selection.thinking ? clampThinkingLevel(model, selection.thinking) : null;
	recordExplicitModelSwitch(ctx, pi, modelRef, thinking, commandRef);
	// Model-only selection does not read thinking today. Report the successful decision without
	// inventing an effective level or adding a telemetry-only getter.
	reporter.applied(fields, { status: "explicit-model", provider, modelId, ...(thinking === null ? {} : { thinking }) });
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
	reporter: FrontmatterReporter,
): Promise<boolean> {
	const fields = selectionFields("model-group", selection.thinking);
	const onError = () => {
		ctx.ui.notify(buildModelGroupSetModelErrorNotification(groupName, route.provider, route.modelId, commandRef), "error");
	};
	if (!(await safeSetModel(pi, route.model, onError))) {
		reporter.selectionFailed(fields, { status: "error", group: groupName, provider: route.provider, modelId: route.modelId }, "set_model_failed");
		return true;
	}
	const thinking = selection.thinking ? clampThinkingLevel(route.model, selection.thinking) : route.thinking;
	recordModelGroupSwitch(ctx, pi, route, groupName, thinking, commandRef);
	reporter.applied(fields, { status: "routed", group: groupName, provider: route.provider, modelId: route.modelId, thinking });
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
	reporter: FrontmatterReporter,
): Promise<boolean> {
	const fields = selectionFields("model-group", selection.thinking);
	try {
		const route = resolveModelGroupRoute(state, ctx, pi, groupName, currentModel);
		if (route.status !== "unknown-fallback") {
			return await applyModelGroupRoute(ctx, pi, route, selection, groupName, commandRef, reporter);
		}
		const detail = unknownGroupDetail(state, groupName);
		ctx.ui.notify(buildModelGroupErrorNotification(groupName, commandRef, detail), "error");
		// An unknown group is no known configuration identifier and has no route failure reason.
		reporter.selectionFailed(fields, { status: "error" });
		return true;
	} catch (error) {
		if (!(error instanceof SpawnRouteError)) {
			throw error;
		}
		ctx.ui.notify(buildModelGroupErrorNotification(groupName, commandRef, error.message), "error");
		reporter.selectionFailed(fields, { status: "error", group: error.group }, error.reason);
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

function blockStreamingFrontmatter(
	state: SchematicState,
	ctx: ExtensionContext,
	pending: PendingCommand,
	selection: ModelSelection,
	readonly: boolean | null,
	streamingBehavior: "steer" | "followUp" | undefined,
): boolean {
	if (!streamingBehavior) {
		return false;
	}
	// The valid directives this gate refuses (the whole input is handled, readonly included).
	const refused = { model: selection.model !== null, group: selection.group !== null, thinking: selection.thinking !== null, readonly: readonly !== null };
	if (hasModelSelection(selection)) {
		ctx.ui.notify(buildStreamingModelSelectionBlockedNotification(formatCommandRef(pending)), "warning");
		frontmatterReporter(state, ctx, pending.type).blockedStreaming(refused);
		return true;
	}
	if (readonly === null) {
		return false;
	}
	ctx.ui.notify(buildStreamingReadonlyFrontmatterBlockedNotification(formatCommandRef(pending)), "warning");
	frontmatterReporter(state, ctx, pending.type).blockedStreaming(refused);
	return true;
}

function refreshModelGroupsState(state: SchematicState, ctx: ExtensionContext) {
	return loadModelGroupsState(state, ctx)?.validation ?? null;
}

/** `refreshModelGroupsState` with the access policy that load used (session-start `model_groups_loaded`). */
function loadModelGroupsState(state: SchematicState, ctx: ExtensionContext) {
	state.modelGroups.groups = [];
	state.modelGroups.validation = null;
	if (!ctx.cwd || !ctx.modelRegistry) {
		return null;
	}
	const access = createModelGroupsAccess(ctx.cwd, ctx.isProjectTrusted());
	const loadedModelGroups = loadModelGroups(access);
	const resolvedModelGroups = validateModelGroups(loadedModelGroups, ctx.modelRegistry);
	state.modelGroups.groups = resolvedModelGroups;
	state.modelGroups.validation = { groups: resolvedModelGroups, loadIssues: loadedModelGroups.issues };
	return { validation: state.modelGroups.validation, access };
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

export default function (pi: ExtensionAPI): void {
	const state: SchematicState = createState();
	// Public schematic:* lifecycle events go to this instance's host bus (events.ts).
	bindPublicEvents(state, pi.events);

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
	registerHandoffBoundary(pi, state);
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

	// ── Readonly mode ───────────────────────────────────────────────

	pi.registerFlag("readonly", {
		description: "Start in readonly mode",
		type: "boolean",
		default: false,
	});

	function toggleReadonly(ctx: ExtensionContext, source: "command" | "shortcut"): void {
		if (!ctx.hasUI) {
			return;
		} // Toggle is a UI-only command, no-op in headless.
		const previous = state.readonlyEnabled;
		state.readonlyEnabled = !state.readonlyEnabled;
		// A pendingRequestedHandoff is a promise to perform a real handoff later; tell
		// the user which mode the fresh context will follow, then nudge the model.
		if (state.pendingRequestedHandoff) {
			if (state.readonlyEnabled) {
				ctx.ui.notify(READONLY_PENDING_HANDOFF_READONLY_ON_NOTIFICATION, "info");
			} else {
				ctx.ui.notify(READONLY_PENDING_HANDOFF_READONLY_OFF_NOTIFICATION, "info");
			}
		}
		state.readonlyNudgePending = true;
		pi.appendEntry("pi-schematic-readonly", { enabled: state.readonlyEnabled });
		updateIndicators(ctx, state);
		ctx.ui.notify(state.readonlyEnabled ? READONLY_ENABLED_STATUS : READONLY_DISABLED_SUMMARY, "info");
		emitReadonlyChange(state, ctx, source, previous);
	}

	pi.registerCommand("readonly", {
		description: READONLY_COMMAND_DESCRIPTION,
		handler: (_args, ctx) =>
			asPromise(() => {
				toggleReadonly(ctx, "command");
			}),
	});

	pi.registerShortcut("ctrl+shift+r", {
		description: "Toggle readonly mode",
		// pi wraps the result in Promise.resolve(...).catch, which a synchronous throw would escape.
		handler: (ctx) =>
			asPromise(() => {
				if (ctx.isIdle()) {
					toggleReadonly(ctx, "shortcut");
				}
			}),
	});

	/** Restore readonly from the branch (or the `--readonly` fallback); returns the restored value and its authority. */
	function rehydrateReadonlyState(ctx: ExtensionContext): { enabled: boolean; source: "branch" | "flag" } {
		const wasEnabled = state.readonlyEnabled;
		const branch = ctx.sessionManager?.getBranch?.() ?? [];
		const restored = getReadonlyRestoration(branch, pi);
		state.readonlyEnabled = restored.enabled;
		// Nudge whenever readonly is (or was) active: the handoff summary is
		// readonly-free by design, so a rebuilt context must relearn the ON posture from
		// live state, and a toggle to OFF must still be announced.
		if (state.readonlyEnabled || wasEnabled) {
			state.readonlyNudgePending = true;
		}
		return restored;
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
			emitReadonlyToolBlock(state, ctx, event.toolName);
			return {
				block: true as const,
				reason: READONLY_WRITE_EDIT_BLOCK_REASON,
			};
		}

		if (event.toolName === "powershell") {
			emitReadonlyToolBlock(state, ctx, "powershell");
			return {
				block: true as const,
				reason: READONLY_POWERSHELL_BLOCK_REASON,
			};
		}

		if (event.toolName === HANDOFF_TOOL_NAME && !state.pendingRequestedHandoff) {
			// One fact: reported as the handoff refusal only, never also as a readonly guard fact.
			emitHandoffRefused(state, ctx, event.toolCallId, "readonly_blocked");
			return {
				block: true as const,
				reason: READONLY_HANDOFF_BLOCK_REASON,
			};
		}

		if (isToolCallEventType("bash", event)) {
			const decision = decideReadonlyBashGuard(event.input.command, ctx.cwd);
			const result = decision.result;
			if (result.action === "block") {
				emitReadonlyBashGuard(state, ctx, undefined, decision);
				return { block: true as const, reason: result.reason };
			}
			if (result.action === "sandbox") {
				// Mutate input.command in-place — SDK has no transform return type.
				// Other tool_call hooks will see the sandbox-wrapped command.
				event.input.command = result.sandboxedCommand;
				state.sandboxedBashCallIds.add(event.toolCallId);
			}
			emitReadonlyBashGuard(state, ctx, undefined, decision);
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
		if (pending.type === "command" && isBuiltinReadonlyBypassCommand(pending.name)) {
			return { action: "continue" };
		}
		if (pending.type === "command" && commands.some((command) => command.name === pending.name && command.source !== "prompt")) {
			return { action: "continue" };
		}

		// Command metadata is already available at input time. This prevents a
		// failed selection from reaching Pi's expansion/agent-start lifecycle.
		populateFrontmatterCache(state, ctx, pi);
		refreshModelGroupsState(state, ctx);

		const selection = resolveModelSelection(state, pending);
		const readonly = resolveReadonlySelection(state, pending);
		if (blockStreamingFrontmatter(state, ctx, pending, selection, readonly, event.streamingBehavior)) {
			return { action: "handled" };
		}
		if (await preflightModelSelection(state, ctx, pi, pending, selection)) {
			return { action: "handled" };
		}

		// Readonly intentionally remains deferred: its authority is resolved with
		// Pi's final skill metadata in before_agent_start.
		state.pendingReadonlyCommands.push(pending);
		return { action: "continue" };
	});

	// ── /notebook command — interactive page selector ────────────────
	pi.registerCommand("notebook", {
		description: "Select a notebook page to view, or set the active notebook topic with /notebook <topic>",
		handler: async (args, ctx) => {
			const topicArg = args.trim();
			if (topicArg) {
				const result = setActiveNotebookTopic(state, topicArg, "human");
				const topicOutcome = topicSetOutcome(result);
				if (ctx.hasUI) {
					const message = result.boundaryHint
						? state.readonlyEnabled
							? buildReadonlyTopicBoundaryNotification(result.boundaryHint.from, result.boundaryHint.to)
							: `Active notebook topic changed: ${result.boundaryHint.from} → ${result.boundaryHint.to}. This is a likely task boundary; handoff is recommended before continuing.`
						: `Active notebook topic: ${result.current}`;
					ctx.ui.notify(message, result.boundaryHint ? "warning" : "info");
				}
				updateIndicators(ctx, state);
				emitNotebookTopic(state, ctx, "human", topicOutcome);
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

	// ── before_agent_start: resolve deferred readonly, then write prompt sections ──
	pi.on("before_agent_start", (event, ctx: ExtensionContext) => {
		if (state.pendingReadonlyCommands.length > 0) {
			populateFrontmatterCache(state, ctx, pi, event.systemPromptOptions.skills);
		}
		consumePendingReadonlyCommands(state, ctx, pi);

		// Update TUI indicators before each user-prompt agent run
		updateIndicators(ctx, state);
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

		// Build the readonly toggle-nudge (one-shot on mode change)
		let readonlyNudgeMsg: { role: "custom"; customType: string; content: string; display: boolean; timestamp: number } | null = null;
		if (state.readonlyNudgePending) {
			state.readonlyNudgePending = false;
			readonlyNudgeMsg = {
				role: "custom",
				customType: "pi-schematic-readonly-nudge",
				content: state.readonlyEnabled
					? state.pendingRequestedHandoff || (state.pendingTopicBoundaryHint?.source === "human" && isHandoffEligible(usage))
						? READONLY_HANDOFF_EXCEPTION_SUMMARY
						: READONLY_ACTIVE_SUMMARY
					: READONLY_DISABLED_SUMMARY + (percent !== null && percent >= 30 ? buildReadonlyDisabledContextSuffix(percent) : ""),
				display: false,
				timestamp: Date.now(),
			};
		}
		const appendReadonlyNudge = () => (readonlyNudgeMsg ? { messages: [...event.messages, readonlyNudgeMsg] } : undefined);

		// In readonly mode, an eligible human topic boundary is equivalent to /handoff:
		// create the same sticky bypass contract only when compaction can proceed.
		// Without an eligible boundary or pending handoff, suppress the watchdog entirely
		// — readonly visibility comes from the toggle-nudge and tool-call blocking
		// errors, not from repeated advisory watchdog text.
		let retainIneligibleHumanBoundary = false;
		if (state.readonlyEnabled && !state.pendingRequestedHandoff) {
			if (discardNonHumanBoundary(state)) {
				state.lastWatchdogBand = null;
				return appendReadonlyNudge();
			}
			if (state.pendingTopicBoundaryHint) {
				if (canPromoteBoundary(state, usage)) {
					// canPromoteBoundary required this sample to be eligible.
					promoteBoundary(state, ctx, true);
				} else if (markBoundaryAdvisory(state)) {
					retainIneligibleHumanBoundary = true;
				} else {
					// Already advised; boundary guidance stays advisory until eligible.
					return appendReadonlyNudge();
				}
			} else {
				// Readonly active, no boundary hint, no pending handoff — suppress watchdog.
				state.lastWatchdogBand = null;
				return appendReadonlyNudge();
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
				return appendReadonlyNudge();
			}

			// Throttle: only nudge when crossing into a higher context-percentage band.
			// Bands: null (<30), 0 (30-49), 1 (50-69), 2 (70+). This prevents nudging
			// every turn once past 30%.
			const band = percent < 50 ? 0 : percent < 70 ? 1 : 2;
			if (state.lastWatchdogBand !== null && band <= state.lastWatchdogBand) {
				return appendReadonlyNudge();
			}
			state.lastWatchdogBand = band;
		}

		const nudge = buildAndRecordNudge(state, ctx, percent, isHandoffEligible(usage));
		if (!retainIneligibleHumanBoundary) {
			state.pendingTopicBoundaryHint = null;
		}
		const injected = {
			messages: [
				...event.messages,
				...(readonlyNudgeMsg ? [readonlyNudgeMsg] : []),
				{
					role: "custom" as const,
					customType: "pi-schematic-watchdog",
					content: nudge.text,
					display: false,
					timestamp: Date.now(),
				},
			],
		};
		nudge.emitInjected();
		return injected;
	});

	// ── session_start: reset state + readonly rehydration + indicators ──
	pi.on("session_start", (event, ctx: ExtensionContext) => {
		// Public facts of this start in contract §5 order: reset terminals (new), the final notebook rebuild,
		// Model Groups loaded (if a load occurred), then readonly restoration (if required).
		const facts: PublicFact[] = [];
		const readonlyOnEntry = state.readonlyEnabled;
		try {
			// Every start, not only "new": resetState below runs only for /new.
			state.sandboxedBashCallIds.clear();
			if (event.reason === "new") {
				// Reset terminals (contract §5), captured before the reset erases them; they keep the old session ID.
				facts.push(...handoffResetFacts(state, "new"));
				resetState(state);
				// Clear any stale TUI indicators from the previous session
				if (ctx.hasUI) {
					ctx.ui.setStatus(STATUS_KEY_HANDOFF, undefined);
					ctx.ui.setStatus(STATUS_KEY_TOPIC, undefined);
					ctx.ui.setStatus(STATUS_KEY_READONLY, undefined);
					ctx.ui.setWidget(WIDGET_KEY_WARNING, undefined);
				}
			}
			// The notebook's final state: reconstructed by registerNotebookRehydration's earlier
			// session_start handler, or reset just above for /new (A2: one fact, no intermediate one).
			facts.push(notebookRebuiltFact(state, ctx, event.reason === "new" ? "new" : "session_start"));

			registerModelGroupAutocomplete(ctx, state);
			const loaded = loadModelGroupsState(state, ctx);
			const validation = loaded?.validation ?? null;
			if (loaded !== null) {
				facts.push(modelGroupsLoadedFact(state, ctx, loaded.validation, loaded.access));
			}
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

			const restored = rehydrateReadonlyState(ctx);
			facts.push(readonlyRestorationFact(state, ctx, readonlyOnEntry, restored, true));
			updateIndicators(ctx, state);
		} finally {
			emitFacts(facts);
		}
	});

	// ── session_shutdown: a /new replaces this instance (pi loads a fresh one for the new
	//    session), so the staged handoff and pending request this instance owns end here, with
	//    cause new and their own session IDs. Changes no schematic behavior: it only marks those
	//    two lifecycles' public records settled (so they get exactly one terminal) and emits.
	//    Pi also replaces the instance on resume, fork, reload and quit; the contract defines no
	//    abandon/clear cause for those, so their open lifecycles stay unmatched and consumers
	//    reconcile at their next session_start (docs/contracts/pi-events-v1.md §6). ──
	pi.on("session_shutdown", (event) => {
		if (event.reason === "new") {
			emitFacts(handoffResetFacts(state, "new"));
		}
	});

	// ── session_tree: invalidate branch-local handoff work, rehydrate the
	//    branch-scoped notebook state, then rehydrate readonly ──
	pi.on("session_tree", (_event, ctx: ExtensionContext) => {
		// Public facts of this transition in contract §5 order: the reset terminals (captured before the
		// invalidation erases them), the final notebook `rebuilt/tree`, then any readonly restoration
		// fact (final posture against the posture on entry).
		const readonlyOnEntry = state.readonlyEnabled;
		const facts = handoffResetFacts(state, "tree");
		try {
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
			facts.push(notebookRebuiltFact(state, ctx, "tree"));
			ensureNotebookToolsActive(pi);
			const restored = rehydrateReadonlyState(ctx);
			facts.push(readonlyRestorationFact(state, ctx, readonlyOnEntry, restored, false));
			updateIndicators(ctx, state);
		} finally {
			emitFacts(facts);
		}
	});

	// ── update TUI indicators after each turn ───────────────────────
	pi.on("turn_end", (_event, ctx: ExtensionContext) => {
		updateIndicators(ctx, state);
	});
}
