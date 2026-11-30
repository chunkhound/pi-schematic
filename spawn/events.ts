/**
 * Public `schematic:spawn_attempt_start` and `schematic:spawn_end` facts (contract pi-events/v1
 * §3.4, issue #119).
 *
 * One `SpawnInvocation` owns a spawn tool call from execution entry to its result: spawn/index.ts
 * opens it before validation, records the typed failure site, the resolved route and the child's
 * setup snapshot at their decision points, emits the start after live publication, and settles the
 * invocation exactly once (`emitSpawnEnd`) after outcome resolution, cleanup and accounting. Abort,
 * reset and render cleanup never emit a terminal of their own.
 *
 * Payloads are built from explicit allowlisted fields only: never prompt, answer, page or error
 * text. Failure kinds come from typed sites and `SpawnRouteError.reason`, never from messages.
 */

import type { SchematicThinkingLevel, SpawnConstraintKey, SpawnRoute, SpawnRouteErrorReason } from "../event-types.js";
import { captureLifecycleContext, elapsedMs, emitPublic, utf8Bytes, type ChildEventContext, type LifecycleContext, type SessionSource } from "../events.js";
import type { SchematicState } from "../state.js";

/** Where a spawn without a returned child failed (contract §3.4); `unknown` outside the named sites. */
type SpawnPreChildSite = "no_model" | "constraint_invalid" | "route" | "session_create" | "unknown";

/**
 * The kind of a spawn's selected primary failure once a child exists. `invalidation` is a stale
 * checkpoint's failure (event outcome `invalidated`); the others are the contract's error kinds.
 */
export type SpawnChildFailure = "invalidation" | "prompt" | "no_output" | "cleanup" | "unknown";

/** The child's setup snapshot, assembled before the session factory is awaited (contract §3.4). */
export interface SpawnSetupSnapshot {
	thinkingRequested: SchematicThinkingLevel;
	constraintKeys: SpawnConstraintKey[];
	/** Executable tools offered to the child. */
	toolCount: number;
	/** Notebook pages listed to the child. */
	notebookPages: number;
	readonly: boolean;
}

interface SpawnChildRecord {
	childSessionId: string | null;
	setup: SpawnSetupSnapshot;
	/** The child session's effective (clamped) thinking level, as the result details report it. */
	thinkingEffective: () => SchematicThinkingLevel;
}

/** One spawn invocation's public lifecycle; process memory only. */
export interface SpawnInvocation {
	readonly spawnId: string;
	/** The originating parent session and start clock, captured at execution entry. */
	readonly lifecycle: LifecycleContext;
	/** UTF-8 bytes of the caller's exact `params.prompt` (not the assembled child prompt). */
	promptBytes: number;
	/** The failure site currently executing before a child exists. */
	site: SpawnPreChildSite;
	/** The recognized route failure, with `site: "route"`. */
	routeErrorReason: SpawnRouteErrorReason | undefined;
	route: SpawnRoute | undefined;
	/** Set once the session factory returned a child (one attempt, published or not). */
	child: SpawnChildRecord | undefined;
	/** UTF-8 bytes of the selected trimmed assistant answer before limiting; 0 until one is selected. */
	resultBytes: number;
	settled: boolean;
}

/** Open the invocation at tool execution entry, before any validation or await. */
export function openSpawnInvocation(ctx: SessionSource, spawnId: string): SpawnInvocation {
	return {
		spawnId,
		lifecycle: captureLifecycleContext(ctx),
		promptBytes: 0,
		site: "unknown",
		routeErrorReason: undefined,
		route: undefined,
		child: undefined,
		resultBytes: 0,
		settled: false,
	};
}

/** UTF-8 bytes of the caller's prompt argument; 0 for a non-string the tool schema would refuse. */
export function promptBytesOf(prompt: unknown): number {
	return typeof prompt === "string" ? utf8Bytes(prompt) : 0;
}

/**
 * The explicit parent event context of the invocation's child tools: child-origin notebook and
 * readonly-guard facts carry `origin: "child"`, this `spawnId` and the originating parent session
 * (the child's own tool context reports the child session). Child facts stay on the parent's bus.
 */
export function childEventContext(invocation: SpawnInvocation): ChildEventContext {
	return Object.freeze({ origin: "child", spawnId: invocation.spawnId, sessionId: invocation.lifecycle.sessionId });
}

/** The session ID a returned child reports; null when unavailable (including a throwing getter). */
function childSessionIdOf(session: { readonly sessionId?: unknown }): string | null {
	try {
		const id = session.sessionId;
		return typeof id === "string" && id !== "" ? id : null;
	} catch {
		return null;
	}
}

/** The child's effective thinking; the requested level when the session cannot report it. */
function thinkingOf(child: SpawnChildRecord): SchematicThinkingLevel {
	try {
		return child.thinkingEffective();
	} catch {
		return child.setup.thinkingRequested;
	}
}

/** Record the returned child (one attempt, counted on factory return) with the setup snapshot assembled before the factory await. */
export function recordSpawnChild(
	invocation: SpawnInvocation,
	session: { readonly sessionId?: unknown },
	setup: SpawnSetupSnapshot,
	thinkingEffective: () => SchematicThinkingLevel,
): void {
	invocation.child = { childSessionId: childSessionIdOf(session), setup, thinkingEffective };
}

/**
 * Emit `spawn_attempt_start` right after live publication. `liveChildren` is sampled at publication
 * and includes this child. Never throws.
 */
export function emitSpawnAttemptStart(state: SchematicState, invocation: SpawnInvocation, liveChildren: number): void {
	const { child, route } = invocation;
	if (child === undefined || route === undefined) {
		return;
	}
	const thinkingEffective = thinkingOf(child);
	emitPublic(state, "schematic:spawn_attempt_start", {
		sessionId: invocation.lifecycle.sessionId,
		spawnId: invocation.spawnId,
		attempt: 1,
		childSessionId: child.childSessionId,
		route,
		thinkingRequested: child.setup.thinkingRequested,
		thinkingEffective,
		constraintKeys: child.setup.constraintKeys,
		promptBytes: invocation.promptBytes,
		toolCount: child.setup.toolCount,
		notebookPages: child.setup.notebookPages,
		readonly: child.setup.readonly,
		liveChildren,
	});
}

/** How an invocation with a returned child resolved (contract §3.4). */
type SpawnChildResolution =
	/** The child's answer was returned: the existing result outcome (stop-reason `error` is `child_error`). */
	| { path: "answer"; outcome: "success" | "aborted" | "error" }
	/** The caught-error path: the selected primary failure, and whether a signalled abort while nonstale applies. */
	| { path: "caught"; failure: SpawnChildFailure; aborted: boolean };

/** The facts of a returned child's terminal beyond its resolution. */
export interface SpawnChildTerminal {
	resolution: SpawnChildResolution;
	/** The returned result text limiter's verdict. */
	truncated: boolean;
	/** True when accounting could not report the child's usage. */
	statsUnavailable: boolean;
	/** The returned child's effective thinking, from the result details. */
	thinkingEffective: SchematicThinkingLevel;
}

type ChildOutcome =
	{ outcome: "success" | "aborted" | "invalidated" } | { outcome: "error"; errorKind: "child_error" | "no_output" | "prompt" | "cleanup" | "unknown" };

function childOutcome(resolution: SpawnChildResolution): ChildOutcome {
	if (resolution.path === "answer") {
		return resolution.outcome === "error" ? { outcome: "error", errorKind: "child_error" } : { outcome: resolution.outcome };
	}
	// A signalled abort while nonstale is aborted; a selected invalidation failure is invalidated;
	// anything else is an error of its failure kind (a concurrent stale state alone changes nothing).
	if (resolution.aborted) {
		return { outcome: "aborted" };
	}
	if (resolution.failure === "invalidation") {
		return { outcome: "invalidated" };
	}
	return { outcome: "error", errorKind: resolution.failure };
}

function emitRejected(state: SchematicState, invocation: SpawnInvocation, common: { sessionId: string | null; spawnId: string; durationMs: number }): void {
	const rejected = { ...common, attempts: 0 as const, childSessionId: null, outcome: "rejected" as const };
	const { route } = invocation;
	switch (invocation.site) {
		case "no_model":
		case "constraint_invalid":
			emitPublic(state, "schematic:spawn_end", { ...rejected, errorKind: invocation.site });
			return;
		case "route":
			emitPublic(state, "schematic:spawn_end", { ...rejected, errorKind: "route", routeErrorReason: invocation.routeErrorReason });
			return;
		case "session_create":
			emitPublic(
				state,
				"schematic:spawn_end",
				route === undefined ? { ...rejected, errorKind: "unknown" } : { ...rejected, errorKind: "session_create", route },
			);
			return;
		case "unknown":
			emitPublic(state, "schematic:spawn_end", { ...rejected, errorKind: "unknown", route });
			return;
	}
}

/**
 * Settle the invocation: emit its single `spawn_end`, after cleanup and accounting. Without a
 * returned child it is `rejected` at the recorded failure site (`terminal` is ignored); with one
 * it describes that child. Idempotent and never throws: a settled invocation emits nothing more.
 */
export function emitSpawnEnd(state: SchematicState, invocation: SpawnInvocation, terminal?: SpawnChildTerminal): void {
	if (invocation.settled) {
		return;
	}
	invocation.settled = true;
	try {
		const common = { sessionId: invocation.lifecycle.sessionId, spawnId: invocation.spawnId, durationMs: elapsedMs(invocation.lifecycle) };
		const { child, route } = invocation;
		if (child === undefined) {
			emitRejected(state, invocation, common);
			return;
		}
		if (route === undefined) {
			return;
		}
		// Without a terminal record the tool call rejected unexpectedly after the child returned:
		// no result text was limited and no accounting reported.
		const settled: SpawnChildTerminal = terminal ?? {
			resolution: { path: "caught", failure: "unknown", aborted: false },
			truncated: false,
			statsUnavailable: true,
			thinkingEffective: thinkingOf(child),
		};
		emitPublic(state, "schematic:spawn_end", {
			...common,
			attempts: 1,
			childSessionId: child.childSessionId,
			route,
			thinkingEffective: settled.thinkingEffective,
			...(settled.statsUnavailable ? { statsUnavailable: true as const } : {}),
			resultBytes: invocation.resultBytes,
			truncated: settled.truncated,
			...childOutcome(settled.resolution),
		});
	} catch {
		// Observation never changes the spawn result.
	}
}
