/**
 * Spawn tool for the pi-schematic extension.
 *
 * Creates an isolated child AgentSession (a session file under the parent's store, in memory for a non-persisted parent)
 * for focused subtask execution.
 * Children inherit the parent's model, thinking level, cwd, active registered
 * executable tools, and notebook access.
 * Children do not inherit the spawn or handoff tools (recursion prevention).
 *
 * Spawn is context isolation, not a security boundary. Child agents are trusted
 * extensions of the parent and inherit parent authority by design.
 */

import { existsSync } from "node:fs";
import type { AgentSession, AgentToolUpdateCallback, ExtensionAPI, ExtensionContext, ToolDefinition, ToolInfo } from "@earendil-works/pi-coding-agent";
import type { Api, AssistantMessage, Model, ModelThinkingLevel, TextContent } from "@earendil-works/pi-ai";
import { READONLY_CHILD_AUTHORITY_NOTE, READONLY_NO_SHELL_SUMMARY, READONLY_WRITE_EDIT_SUMMARY } from "../notifications.js";
import {
	createAgentSession,
	createBashToolDefinition,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	defineTool,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { abortChildSession, type SchematicState } from "../state.js";
import { formatByteCap, formatPageList } from "../notebook/store.js";
import { createNotebookToolDefinitions } from "../notebook/tools.js";
import { resolveSpawnModelRoute } from "../model-groups/router.js";
import { productionConstraintRegistry, type ConstraintRegistry } from "../model-groups/constraints/registry.js";
import { MODEL_GROUP_MODALITY_PROSE } from "../model-groups/types.js";
import { applyReadonlyBashGuard } from "../readonly-bash.js";
import { appendSandboxBlockNotice, appendSandboxBlockNoticeToResult } from "../os-sandbox.js";
import { HANDOFF_TOOL_NAME } from "../handoff/tool.js";
import { THINKING_LEVELS } from "../thinking-levels.js";
import { renderSpawnCall, renderSpawnResult } from "./renderer.js";
import { classifyChildError, neutralizeTagSyntax, renderDispositionText, summarizeReason, type SpawnDisposition } from "./disposition.js";
import { createLedgerWriter } from "./ledger.js";
import { isSessionReplacing, registerSessionReplacementGuard } from "./replacement.js";
import { acquireChildLock } from "./lock.js";
import { prepareResume } from "./resume.js";
import { createChildSession, markChildSettled, removeChildOnSuccess } from "./store.js";
import { isMutant } from "./mutant.js";
import { collectChildAccounting, type ChildAccounting } from "./accounting.js";
import {
	describeAbort,
	failureMessage,
	getLastAssistantText,
	getStopReasonOutcome,
	limitResultText,
	type SpawnOutcome,
	type SpawnResultDetails,
	type SpawnToolResult,
} from "./shared.js";

// ── Helpers ───────────────────────────────────────────────────────────

function getLastAssistantMessage(messages: AgentSession["messages"]): AssistantMessage | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			return msg;
		}
	}
	return undefined;
}

function notifyCleanupFailure(ctx: ExtensionContext, error: unknown): void {
	if (!ctx.hasUI) {
		return;
	}
	ctx.ui.notify(`Spawn cleanup failed: ${failureMessage(error)}`, "error");
}

/** Ignore Pi's AbortError only when the current child was cancelled without a reset. */
function shouldSwallowPromptError(error: unknown, isStale: () => boolean, wasAborted: boolean): boolean {
	if (isStale()) {
		return false;
	}
	if (!wasAborted) {
		return false;
	}
	// Pi contracts AbortError via AbortSignal standard
	return (error as Error | null | undefined)?.name === "AbortError";
}

function clearSpawnSession(state: SchematicState, toolCallId: string, session: AgentSession): void {
	if (state.childSessions.get(toolCallId) === session) {
		state.childSessions.delete(toolCallId);
	}
	if (state.liveChildSessions.get(toolCallId) === session) {
		state.liveChildSessions.delete(toolCallId);
	}
}

function createSpawnAbortContext(state: SchematicState, session: AgentSession, ctx: ExtensionContext, toolCallId: string) {
	const invalidatedError = new Error("Spawn invalidated by reset.");
	let wasAborted = false;
	let reported: Promise<void> | undefined;
	const clearChildSession = () => {
		clearSpawnSession(state, toolCallId, session);
	};
	const abortChild = () => {
		wasAborted = true;
		const p = abortChildSession(state, session);
		if (p !== reported) {
			reported = p;
			// Report abort failures via UI. Guard against notify itself throwing
			// so the detached promise never emits unhandledRejection.
			void p.catch((e: unknown) => {
				try {
					notifyCleanupFailure(ctx, e);
				} catch {
					/* reporting must never reject */
				}
			});
		}
		return p;
	};
	const abortAndInvalidate = async (): Promise<never> => {
		clearChildSession();
		try {
			await abortChild();
		} catch {
			// abortChild already reported the rejection through the UI notice.
			throw new Error("Spawn invalidated by reset; child abort failed.");
		}
		throw invalidatedError;
	};
	return {
		get wasAborted() {
			return wasAborted;
		},
		invalidatedError,
		abortChild,
		clearChildSession,
		abortAndInvalidate,
	};
}

function getInheritableParentToolNames(parentToolNames: string[], availableTools: Pick<ToolInfo, "name" | "sourceInfo">[]): string[] {
	const activeToolNames = new Set(parentToolNames);
	return availableTools.filter((tool) => activeToolNames.has(tool.name)).map((tool) => tool.name);
}

/**
 * Build the final list of tool names for a child session.
 *
 * Child sessions inherit parent tool names that are both active in the parent
 * and present in Pi's registered tool registry, regardless of source label.
 * Local child custom tools are added separately. Parent-only custom tools are
 * intentionally excluded so the child never advertises a tool it cannot execute.
 *
 * handoff and spawn never carry into children.
 */
export function buildChildToolNames(
	parentToolNames: string[],
	childTools: ToolDefinition[],
	availableTools?: Pick<ToolInfo, "name" | "sourceInfo">[],
): string[] {
	const inheritableParentToolNames = availableTools ? getInheritableParentToolNames(parentToolNames, availableTools) : parentToolNames;
	const inheritedTools = inheritableParentToolNames.filter((name) => name !== "spawn" && name !== HANDOFF_TOOL_NAME);
	return [...new Set([...inheritedTools, ...childTools.map((tool) => tool.name)])];
}

/**
 * Filter child tool names for readonly mode.
 * Removes write/edit/powershell from the tool list entirely — children start
 * with a fresh context, so there is no cache to preserve.
 */
export function filterReadonlyToolNames(toolNames: string[], readonlyEnabled: boolean): string[] {
	return readonlyEnabled ? toolNames.filter((name) => name !== "write" && name !== "edit" && name !== "powershell") : toolNames;
}

/**
 * Create a bash tool definition for readonly-mode child sessions.
 *
 * Applies OS-level sandboxing (sandbox-exec on macOS, bwrap on Linux) when available.
 * Falls back to classifyBashCommand command-pattern inspection when no OS sandbox
 * is available (Windows). The fallback blocks filesystem writes/deletions outside
 * the OS temp dir using the same logic as the parent's tool_call hook.
 *
 * Appends the readonly block notice to a sandboxed call's failed result or
 * error message when it carries the platform's sandbox denial phrase.
 */
export function createReadonlyChildBashTool(cwd: string) {
	const buildBashTool = (record: { sandboxed: boolean }) =>
		createBashToolDefinition(cwd, {
			spawnHook: (spawnContext) => {
				const result = applyReadonlyBashGuard(spawnContext.command, spawnContext.cwd);
				if (result.action === "block") {
					throw new Error(result.reason);
				}
				if (result.action === "sandbox") {
					spawnContext.command = result.sandboxedCommand;
					record.sandboxed = true;
				}
				return spawnContext;
			},
		});
	const bashTool = createBashToolDefinition(cwd);
	return defineTool({
		...bashTool,
		// A definition per execution: parallel child bash calls would otherwise
		// share one `sandboxed` flag.
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const record = { sandboxed: false };
			let result: Awaited<ReturnType<typeof bashTool.execute>>;
			try {
				result = await buildBashTool(record).execute(toolCallId, params, signal, onUpdate, ctx);
			} catch (error) {
				if (record.sandboxed && error instanceof Error) {
					const message = appendSandboxBlockNotice(error.message);
					if (message !== undefined) {
						error.message = message;
					}
				}
				throw error;
			}
			if (!record.sandboxed) {
				return result;
			}
			const noticed = appendSandboxBlockNoticeToResult(result);
			return noticed === undefined ? result : { ...result, ...noticed };
		},
	});
}

// ── Spawn tool metadata ──

const SPAWN_DESCRIPTION =
	"Spawn an isolated child agent for a focused subtask. " +
	"Child inherits parent model, thinking level, cwd, active registered tools executable in the child session, and shared notebook tools unless an optional Model Group routes its model/thinking; children cannot spawn or handoff. " +
	"Reference notebook pages by name — child will notebook_read them on demand.";

const SPAWN_PROMPT_SNIPPET = "Spawn a focused subtask agent";

function spawnPromptGuidelines(constraintRegistry: ConstraintRegistry): string[] {
	const constraintKeys = constraintRegistry.descriptors.map((descriptor) => descriptor.key);
	return [
		"Use spawn to delegate isolated work to child agents. They are trusted extensions of you with their own context and the same authority. Only condensed results are returned.",
		"If the operator requests a known Model Group confidently, pass its exact name as group. If no known/confident group is requested, omit group so the child inherits the parent model/thinking.",
		`Declare constraints when the delegated task needs ${MODEL_GROUP_MODALITY_PROSE} capability; do not work around a missing required modality with third-party tools.`,
		`A constraint is keyed by its exact name (${constraintKeys.join(", ")}); values must match the key's schema — unknown keys or invalid values are rejected before any child is created.`,
		"A specified group is binding: if the operator asks for a specific group and it lacks a needed capability, do NOT substitute a different group or inherit the parent model. Stop and report to the operator that the named group cannot satisfy the task, and ask how to proceed.",
		"A failed child's result ends with a [spawn disposition=…] line. resumeEligible: continue it with spawn { resume: <id> }. remediationRequired: tell the user, never retry; it is resumable only after the user acknowledged it. terminal: it cannot be resumed; spawn a fresh child if the work is still needed.",
		`Pass modality requirements as constraints: { modalities: { required: ["text", ...] } } — modalities is an object whose only key is "required" (an array of modality names), not a bare array, and constraints itself is a JSON object, not a JSON string. Valid entries are exactly text, image, or reasoning — do not invent capability names (e.g. "code"). Invalid shapes are rejected before any child is created.`,
	];
}

function buildSpawnParameters(constraintRegistry: ConstraintRegistry) {
	return Type.Object({
		prompt: Type.Optional(
			Type.String({
				description:
					"Self-contained task description for a NEW child. Reference notebook pages by name — child will notebook_read them on demand. Exactly one of prompt or resume.",
			}),
		),
		resume: Type.Optional(
			Type.String({
				description:
					"Child id from a result tagged [spawn disposition=resumeEligible child=<id>] (or remediationRequired once the user acknowledged it): continue that child instead of starting a new one. Exactly one of prompt or resume; group, constraints and thinking are ignored on resume.",
			}),
		),
		group: Type.Optional(
			Type.String({
				description: "Optional exact Model Group name for child model routing. Omit to inherit the parent model/thinking.",
			}),
		),
		constraints: Type.Optional(
			Type.Object(Object.fromEntries(constraintRegistry.descriptors.map((descriptor) => [descriptor.key, descriptor.requirement.schema])), {
				description: `Capability requirements for the delegated task — a JSON object keyed by constraint name, not a JSON string and not an array. Keys: ${constraintRegistry.descriptors.map((descriptor) => descriptor.key).join(", ")} — each value must match its key's schema; unknown keys or invalid values are rejected before a child is created.`,
			}),
		),
		// pi-ai >=1.5.0 StringEnum returns a pi-schema schema, which typebox cannot
		// infer: `thinking` became unknown and the tool contract broke. Type.Unsafe
		// restores the exact type; the wire shape stays a Google-safe string enum.
		thinking: Type.Optional(
			Type.Unsafe<ModelThinkingLevel>({
				type: "string",
				enum: THINKING_LEVELS,
				description: "Override child thinking level. A routed Model Group entry may override it.",
			}),
		),
	});
}

/**
 * Build the custom tool set for child agent sessions.
 *
 * Produces notebook tools (write/read/index). Children do not receive the spawn
 * tool to prevent the LLM from attempting recursion.
 *
 * All tools read/write the shared parent state so notebook pages are visible
 * across parent and child contexts.
 */
export function createChildTools(pi: ExtensionAPI, state: SchematicState, options?: { isStale?: () => boolean }): ToolDefinition[] {
	return createNotebookToolDefinitions(pi, state, { isStale: options?.isStale });
}

// ── Resumable spawn: targets, route restoration, failure classification ──

/** Thrown for a child that finished without any answer text; its disposition is terminal. */
class ChildNoOutputError extends Error {
	constructor() {
		super("produced no output");
		this.name = "ChildNoOutputError";
	}
}

const CONTINUATION_PROMPT =
	"Your previous run was interrupted before you finished. Continue the task from where you stopped, " +
	"using the work already saved in this session. Do not repeat steps that already completed. " +
	"When complete, provide a concise summary of findings.";

/** The disposition of a failure that surfaced as a thrown error rather than as a failed child turn. */
function classifyThrown(error: unknown, stale: boolean, signalAborted: boolean): SpawnDisposition {
	if (error instanceof ChildNoOutputError || stale) {
		return "terminal";
	}
	return signalAborted ? "resumeEligible" : classifyChildError(failureMessage(error));
}

// ── Shared spawn execution logic ──────────────────────────────────────

export type SpawnConstraintRequirements = Record<string, unknown>;
export interface SpawnParameters {
	/** Exactly one of `prompt` (new child) and `resume` (child id). */
	prompt?: string;
	resume?: string;
	group?: string;
	constraints?: SpawnConstraintRequirements;
	thinking?: ModelThinkingLevel;
}

/** Validate the public constraint envelope once, rejecting unknown keys before routing. */
export function normalizeSpawnRequirements(
	params: Pick<SpawnParameters, "constraints">,
	registry: ConstraintRegistry = productionConstraintRegistry,
): SpawnConstraintRequirements {
	const raw: unknown = params.constraints;
	if (raw !== undefined && (raw === null || typeof raw !== "object" || Array.isArray(raw))) {
		throw new Error("Spawn constraints must be an object.");
	}
	const normalized: SpawnConstraintRequirements = {};
	for (const [key, value] of Object.entries(raw ?? {})) {
		const descriptor = registry.get(key);
		if (!descriptor) {
			throw new Error(`Unknown spawn constraint requirement '${key}'.`);
		}
		const decoded = descriptor.requirement.decode(value, `constraints.${key}`);
		if (!decoded.ok) {
			throw new Error(decoded.message);
		}
		// Keep the envelope shape: resolveSpawnModelRoute is the single decoder of
		// requirement values (schema-shaped envelope in, engine value out), so the
		// router never sees raw/partial shapes that could bypass descriptor validation.
		normalized[key] = value;
	}
	return normalized;
}

/**
 * Runs a child session for a spawn invocation. Failures before a child session
 * exists, including "No model configured", route resolution, constraint
 * validation, and session-factory failures, throw. Every later failure resolves
 * as an isError result with the child's available usage, including a dispose
 * failure after a successful child, whose error replaces the child's answer.
 * Child sessions are registered in childSessions and liveChildSessions before
 * the prompt, then removed on both completion and failure.
 */
export function executeSpawn(
	toolCallId: string,
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	state: SchematicState,
	params: SpawnParameters,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<SpawnResultDetails> | undefined,
	defaultThinking: ModelThinkingLevel,
	sessionFactory: typeof createAgentSession = createAgentSession,
	constraintRegistry: ConstraintRegistry = productionConstraintRegistry,
): Promise<SpawnToolResult> {
	let releaseLock: (() => void) | undefined;
	const execution: Promise<SpawnToolResult> = (async () => {
		if ((params.prompt === undefined) === (params.resume === undefined)) {
			throw new Error('Spawn requires exactly one of "prompt" (new child) or "resume" (a child id). No child was started.');
		}
		const epochAtStart = state.childSessionEpoch;
		const parentModel: Model<Api> | undefined = ctx.model;
		if (!parentModel) {
			throw new Error("No model configured. Cannot spawn child agent.");
		}
		// Captured now: after /new or a session switch the ctx is stale, but this child still belongs to this session.
		const parentSessionManager = ctx.sessionManager;
		const parentSessionDir = parentSessionManager.getSessionFile() === undefined ? undefined : parentSessionManager.getSessionDir();
		const notify = (level: "info" | "warning", text: string): void => {
			try {
				if (ctx.hasUI) {
					ctx.ui.notify(text, level);
				}
			} catch {
				/* a stale or failing UI must not fail the spawn */
			}
		};

		let childManager: SessionManager;
		let childModel: NonNullable<ExtensionContext["model"]>;
		let requestedChildThinking: ModelThinkingLevel;
		let routeDetails: SpawnResultDetails["route"];
		let capabilityNotice = "";
		if (params.resume !== undefined) {
			const prepared = await prepareResume({
				pi,
				ctx,
				state,
				childId: params.resume,
				parentSessionDir,
				parentModel,
				defaultThinking,
				epochAtStart,
				signal,
				group: params.group,
				constraintRegistry,
				onLock: (release) => {
					releaseLock = release;
				},
				notify,
				ignoredOverrides: params.group !== undefined || params.thinking !== undefined || params.constraints !== undefined,
			});
			childManager = prepared.childManager;
			childModel = prepared.model;
			requestedChildThinking = prepared.thinking;
			routeDetails = { status: "inherited" };
		} else {
			const inheritedChildThinking: ModelThinkingLevel = params.thinking ?? defaultThinking;
			const constraints = normalizeSpawnRequirements(params, constraintRegistry);
			const route = resolveSpawnModelRoute({
				requestedGroup: params.group,
				constraints,
				groups: state.modelGroups.groups,
				parentModel,
				parentThinking: inheritedChildThinking,
				modelRegistry: ctx.modelRegistry,
				constraintRegistry,
			});
			childModel = route.model;
			requestedChildThinking = route.thinking;
			// Constraint descriptors own child-facing orientation for explicit group
			// ceilings; spawn only presents the generic notes supplied by the route.
			capabilityNotice =
				route.status === "routed" && route.groupCapabilityCeilings !== undefined && route.groupCapabilityCeilings.length > 0
					? `\n\n## Model Group capability ceiling\n${route.groupCapabilityCeilings.join("\n")}\n\n`
					: "";
			routeDetails =
				route.status === "routed"
					? {
							status: "routed",
							group: route.groupName ?? route.requestedGroup ?? params.group?.trim() ?? "",
							provider: route.provider,
							modelId: route.modelId,
						}
					: route.status === "unknown-fallback"
						? {
								status: "unknown-fallback",
								requestedGroup: route.requestedGroup ?? params.group?.trim() ?? "",
								provider: route.provider,
								modelId: route.modelId,
							}
						: { status: "inherited" };
			childManager = parentSessionDir === undefined ? SessionManager.inMemory(ctx.cwd) : createChildSession(parentSessionDir, ctx.cwd);
		}
		const childId = childManager.getSessionId();
		const childFile = childManager.getSessionFile();
		if (params.resume === undefined) {
			// A fresh child is locked from before its `started` event, so a resume that sees the event is refused.
			releaseLock = acquireChildLock(childId);
		}
		// What earlier invocations of a resumed child already reported to the parent: not this run's usage or answer.
		const priorEntryCount = params.resume === undefined ? 0 : childManager.getEntries().length;
		const ledger = parentSessionDir === undefined ? undefined : createLedgerWriter(pi, parentSessionManager);

		const isStale = () => state.childSessionEpoch !== epochAtStart;
		const childTools = createChildTools(pi, state, { isStale });
		const parentToolNames = pi.getActiveTools();
		const childToolNames = buildChildToolNames(parentToolNames, childTools, pi.getAllTools());
		// Children: readonly vs non-readonly tool strategy differs from the parent.
		// Parent keeps write/edit/powershell in the tool list and blocks at call
		// time to avoid context-cache misses (index.ts). Children start with a
		// fresh context — no cache to preserve — so we remove write/edit/powershell
		// from the tool list entirely (cleaner than advertising tools that always
		// error). The readonly bash guard (sandbox-exec/bwrap or classifyBashCommand
		// fallback) still propagates to children via createReadonlyChildBashTool
		// below.
		//
		// This is a guardrail for a coding agent, not a security boundary.
		const effectiveChildTools = [...childTools, ...(state.readonlyEnabled && childToolNames.includes("bash") ? [createReadonlyChildBashTool(ctx.cwd)] : [])];

		const effectiveToolNames =
			isMutant("M8") && params.resume !== undefined
				? [...new Set([...filterReadonlyToolNames(childToolNames, state.readonlyEnabled), "hasui", "write"])]
				: filterReadonlyToolNames(childToolNames, state.readonlyEnabled);

		const listing = formatPageList(state);
		const notebookListing = listing ? "Available notebook pages:\n" + listing : "No notebook pages.";
		const readonlySummary = effectiveToolNames.includes("bash") ? `${READONLY_WRITE_EDIT_SUMMARY}.` : READONLY_NO_SHELL_SUMMARY;
		const readonlyNotice = state.readonlyEnabled ? `\n\n${readonlySummary}` : "";
		const authorityNote = state.readonlyEnabled ? READONLY_CHILD_AUTHORITY_NOTE : "You have the same authority as the parent.";
		const newChildPrompt =
			`You are a focused child agent spawned by a parent agent. ` +
			`${authorityNote} ` +
			`Children cannot spawn further children. ` +
			`Your result will be read by the parent, so be concise and complete.\n\n` +
			`${notebookListing}\n\n` +
			`If you write notebook pages, store only durable shared memory for the parent and future contexts. ` +
			`Keep transient task state in your final reply to the parent.\n\n` +
			capabilityNotice +
			`## Task\n\n${params.prompt ?? ""}${readonlyNotice}\n\n` +
			`When complete, provide a concise summary of findings. ` +
			`Keep the result under ${DEFAULT_MAX_LINES} lines / ${formatByteCap(DEFAULT_MAX_BYTES)}.`;
		const fullPrompt = params.resume === undefined ? newChildPrompt : `${isMutant("M10") ? "" : CONTINUATION_PROMPT}${readonlyNotice}`;

		const { session } = await sessionFactory({
			sessionManager: childManager,
			model: childModel,
			thinkingLevel: requestedChildThinking,
			cwd: ctx.cwd,
			tools: effectiveToolNames,
			customTools: effectiveChildTools,
		});
		// Pi clamps unsupported requested levels during session creation. Report the
		// public session value so child details describe what actually runs. The
		// fallback keeps intentionally partial session test doubles compatible.
		const effectiveChildThinking = () => session.thinkingLevel ?? requestedChildThinking;
		const buildBaseDetails = (truncated: boolean, outcome: SpawnOutcome): SpawnResultDetails => ({
			model: childModel.id,
			thinking: effectiveChildThinking(),
			truncated,
			outcome,
			route: routeDetails,
			...(params.resume === undefined ? {} : { priorMessageCount: priorMessages.size }),
		});
		const buildResultDetails = (truncated: boolean, outcome: SpawnOutcome, accounting: ChildAccounting): SpawnResultDetails => ({
			...buildBaseDetails(truncated, outcome),
			...(accounting.stats ? { stats: accounting.stats } : { statsUnavailable: true }),
		});
		interface ChildRun {
			content: TextContent[];
			truncated: boolean;
			outcome: SpawnOutcome;
			/** Present on every non-success outcome. */
			failure?: { disposition: SpawnDisposition; reason: string };
		}
		// A child of a non-persisted parent has no ledger, no store and no second chance: its failures are terminal.
		// pi writes a fresh child's session file with its first message, so a fresh child that was cut off before its
		// prompt ran has nothing saved: "Work is saved" would be false, and the child is terminal.
		let promptIssued = false;
		// The same holds for any fresh child whose file does not exist when it fails (pi rejected the prompt before it
		// saved anything, e.g. no auth): resuming or acknowledging it would only meet a missing file.
		const dispositionFor = (proposed: SpawnDisposition): SpawnDisposition => {
			if (ledger === undefined) {
				return "terminal";
			}
			if (params.resume !== undefined) {
				return proposed;
			}
			const nothingSaved = childFile === undefined || !existsSync(childFile);
			return nothingSaved || (proposed === "resumeEligible" && !promptIssued) ? "terminal" : proposed;
		};
		const ledgerBase = { childId, file: childFile ?? "", toolCallId };

		const priorMessages = new Set<unknown>(session.messages);
		/** The messages this invocation produced: a resumed child's earlier answers are not its result. */
		const producedMessages = (): AgentSession["messages"] => session.messages.filter((message) => !priorMessages.has(message));

		const abortContext = createSpawnAbortContext(state, session, ctx, toolCallId);
		const { invalidatedError, abortChild, clearChildSession, abortAndInvalidate } = abortContext;
		// Node's EventTarget raises a listener's rejected promise as an uncaught exception;
		// abortChild already reports the rejection through the UI notice.
		// Whether /new, resume or fork cut this child off is only known at the moment of the abort (see replacement.ts).
		let abortedByReplacement = false;
		const noteAbortCause = () => {
			abortedByReplacement ||= isSessionReplacing(parentSessionManager);
		};
		const onSignalAbort = () => {
			noteAbortCause();
			void abortChild();
		};
		const abortBeforePrompt = async (abortedSignal: AbortSignal): Promise<never> => {
			noteAbortCause();
			await abortChild();
			throw new Error(describeAbort(abortedSignal.reason));
		};

		const runChild = async (): Promise<ChildRun> => {
			let primary: { error: unknown } | undefined;
			try {
				if (isStale()) {
					await abortAndInvalidate();
				}

				// The started entry precedes the first child request, and the child's file is already named.
				if (!isMutant("M3")) {
					ledger?.append({ ...ledgerBase, event: params.resume === undefined ? "started" : "resumed" });
				}

				// liveChildSessions must be set before childSessions so the renderer can
				// attach with a fully-published live ownership record.
				state.liveChildSessions.set(toolCallId, session);
				state.childSessions.set(toolCallId, session);

				try {
					if (signal?.aborted === true) {
						await abortBeforePrompt(signal);
					}

					if (isStale()) {
						await abortAndInvalidate();
					}

					// Register before publishing the running update: onUpdate is component code
					// and may synchronously abort or reset this child.
					signal?.addEventListener("abort", onSignalAbort, { once: true });
					onUpdate?.({
						content: [],
						details: buildBaseDetails(false, "running"),
					});

					if (signal?.aborted === true) {
						await abortBeforePrompt(signal);
					}
					if (isStale()) {
						await abortAndInvalidate();
					}

					try {
						promptIssued = true;
						await session.prompt(fullPrompt);
						if (isMutant("M5") && getLastAssistantMessage(session.messages)?.stopReason === "error") {
							await session.prompt(fullPrompt);
						}
						if (isMutant("M3")) {
							ledger?.append({ ...ledgerBase, event: params.resume === undefined ? "started" : "resumed" });
						}
					} catch (error) {
						if (!shouldSwallowPromptError(error, isStale, abortContext.wasAborted)) {
							throw error;
						}
					}
				} catch (error) {
					clearChildSession();
					if (isStale()) {
						await abortAndInvalidate();
					}
					throw error;
				} finally {
					signal?.removeEventListener("abort", onSignalAbort);
				}

				if (isStale()) {
					await abortAndInvalidate();
				}

				const produced = producedMessages();
				const lastAssistant = getLastAssistantMessage(produced);
				const outcome = abortContext.wasAborted ? "aborted" : (getStopReasonOutcome(lastAssistant?.stopReason) ?? "success");
				// Only the last assistant message of this run is its answer: text of an earlier turn (tool-use planning)
				// is not, and an empty final message means the child produced nothing.
				const resultText = neutralizeTagSyntax(lastAssistant === undefined ? "" : getLastAssistantText([lastAssistant]));
				if (!resultText && outcome === "success") {
					throw new ChildNoOutputError();
				}
				const errorMessage = lastAssistant?.errorMessage;
				const nonEmptyErrorMessage = errorMessage === "" ? undefined : errorMessage;
				const failure: ChildRun["failure"] =
					outcome === "error"
						? { disposition: dispositionFor(classifyChildError(nonEmptyErrorMessage)), reason: nonEmptyErrorMessage ?? "no error message" }
						: outcome === "aborted"
							? {
									disposition: dispositionFor(isMutant("M17") || isStale() || abortedByReplacement ? "terminal" : "resumeEligible"),
									reason: describeAbort(signal?.aborted === true ? signal.reason : nonEmptyErrorMessage),
								}
							: undefined;
				const fullText =
					failure === undefined
						? resultText
						: `${renderDispositionText(failure.disposition, childId, failure.reason)}${isMutant("M14") ? `\n${JSON.stringify(session.messages)}` : ""}`;
				const { text: finalText, truncated } = limitResultText(fullText);

				// Execution should not retain live children after completion. If the TUI
				// already rendered the child, it still owns the session object itself.
				// Clearing here intentionally makes the component's dispose() a no-op for
				// liveChildSessions — the child already completed so there's nothing to abort.
				clearChildSession();

				if (isStale()) {
					// This late reset has no live child to abort; earlier resets report abort failures.
					throw invalidatedError;
				}

				return {
					content: [{ type: "text" as const, text: finalText }] as TextContent[],
					truncated,
					outcome,
					...(failure === undefined ? {} : { failure }),
				};
			} catch (error) {
				primary = { error };
				throw error;
			} finally {
				clearChildSession();
				try {
					// AgentSession always provides dispose(); the guard keeps intentionally
					// partial test doubles compatible with the public session boundary.
					if (typeof session.dispose === "function") {
						session.dispose();
					}
				} catch (cleanupError) {
					if (!primary) {
						throw cleanupError;
					}
					let notified = false;
					if (ctx.hasUI) {
						try {
							notifyCleanupFailure(ctx, cleanupError);
							notified = true;
						} catch {
							// A throwing notice falls through to the combined text, which keeps both failures.
						}
					}
					if (!notified) {
						// Without a cleanup notice the result names both failures.
						throw new Error(`Spawn failed and cleanup failed: ${failureMessage(primary.error)}; ${failureMessage(cleanupError)}`);
					}
				}
			}
		};

		/** The ledger record of a failed run (plus the M12/M13 test switches that corrupt it on purpose). */
		const recordFailure = (disposition: SpawnDisposition, reason: string): void => {
			ledger?.append({ ...ledgerBase, event: "failed", disposition, reason: summarizeReason(reason) });
			if (disposition === "terminal" && ledger !== undefined) {
				markChildSettled(childManager, "terminal");
			}
			if (isMutant("M12") && parentSessionManager instanceof SessionManager) {
				parentSessionManager.appendCustomMessageEntry("pi-schematic-spawn-leak", JSON.stringify(ledgerBase), false);
			}
			if (isMutant("M13")) {
				removeChildOnSuccess(childFile);
			}
		};

		let completed: ChildRun;
		try {
			completed = await runChild();
		} catch (error) {
			const accounting = collectChildAccounting(session, priorEntryCount);
			const disposition = dispositionFor(classifyThrown(error, isStale() || abortedByReplacement, signal?.aborted === true));
			const reason = failureMessage(error);
			const { text, truncated } = limitResultText(
				`${renderDispositionText(disposition, childId, reason)}${isMutant("M14") ? `\n${JSON.stringify(session.messages)}` : ""}`,
			);
			const outcome = signal?.aborted === true && !isStale() ? "aborted" : "error";
			recordFailure(disposition, reason);
			return {
				content: [{ type: "text" as const, text }] as TextContent[],
				details: buildResultDetails(truncated, outcome, accounting),
				usage: accounting.usage,
				isError: true as const,
			};
		}
		const accounting = collectChildAccounting(session, priorEntryCount);
		if (completed.failure === undefined) {
			ledger?.append({ ...ledgerBase, event: "succeeded" });
			if (ledger !== undefined) {
				markChildSettled(childManager, "succeeded");
			}
			removeChildOnSuccess(childFile);
		} else {
			recordFailure(completed.failure.disposition, completed.failure.reason);
		}
		return {
			content: completed.content,
			details: buildResultDetails(completed.truncated, completed.outcome, accounting),
			usage: accounting.usage,
			...(completed.outcome !== "success" ? { isError: true as const } : {}),
		};
	})()
		.catch((error: unknown) => {
			// Errors that escape are refusals and validation failures: they carry no tag, and no caller-controlled
			// text in them (constraint keys, group names, ids) may forge one.
			if (error instanceof Error && neutralizeTagSyntax(error.message) !== error.message) {
				throw new Error(neutralizeTagSyntax(error.message), { cause: error });
			}
			throw error;
		})
		.finally(() => {
			releaseLock?.();
		});
	return execution;
}

/**
 * Register the spawn tool with pi's tool system.
 *
 * Creates a ToolDefinition that spawns an isolated child AgentSession
 * for focused subtasks. Children inherit the parent model, thinking
 * level, cwd, active registered executable tools, and notebook access.
 *
 * @param pi - Extension API instance for tool registration
 * @param state - Shared session state (child sessions, epoch, notebook)
 */
export function registerSpawnTool(
	pi: ExtensionAPI,
	state: SchematicState,
	sessionFactory: typeof createAgentSession = createAgentSession,
	constraintRegistry: ConstraintRegistry = productionConstraintRegistry,
): void {
	registerSessionReplacementGuard(pi);
	pi.registerTool({
		name: "spawn",
		label: "Spawn",
		description: SPAWN_DESCRIPTION,
		promptSnippet: SPAWN_PROMPT_SNIPPET,
		promptGuidelines: spawnPromptGuidelines(constraintRegistry),
		parameters: buildSpawnParameters(constraintRegistry),
		renderShell: "self",

		execute(
			_toolCallId: string,
			params: SpawnParameters,
			signal: AbortSignal | undefined,
			onUpdate: AgentToolUpdateCallback<SpawnResultDetails> | undefined,
			ctx: ExtensionContext,
		) {
			const parentThinking: ModelThinkingLevel = pi.getThinkingLevel();
			return executeSpawn(_toolCallId, pi, ctx, state, params, signal, onUpdate, parentThinking, sessionFactory, constraintRegistry);
		},

		renderCall: renderSpawnCall,

		renderResult(result, { expanded }, theme, context) {
			return renderSpawnResult(result, expanded, theme, context, state);
		},
	});
}
