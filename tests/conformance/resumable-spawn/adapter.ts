// Adapter contract (04-test-plan.md §3) + the D7 tag parser. Everything here is stack-neutral: an adapter
// for another implementation provides the same observations from its own process.
import type { RequestRecord, StepInput, FakeLlmState } from "../../fake-llm/server.js";
import type { Disposition, Given, OutageMode, RestartReason, SpawnArgs, Tier } from "./types.js";

/** D7: `[spawn disposition=<resumeEligible|remediationRequired|terminal> child=<id>]` */
export const TAG_REGEX = /\[spawn disposition=(\w+) child=([\w.-]+)\]/g;
/** Feature-owned identifiers, shared with the implementation contract. */
export const SPAWN_LEDGER_CUSTOM_TYPE = "pi-schematic-spawn";
export const SPAWN_STORE_DIRNAME = "spawn";
/** Test-only mutant switch (04-test-plan §8). The P6 implementation reads `process.env[SPAWN_MUTANT_ENV]` AT CALL TIME and,
 *  when it is exactly one mutant id (`M1`..`M19`), injects that mutant's defect; unset/empty = correct behaviour.
 *  The runner sets it in the process env around a scenario (in-process adapter shares it; the host adapter pins it into the pi child env). */
export const SPAWN_MUTANT_ENV = "PI_SCHEMATIC_SPAWN_MUTANT";
export interface TagMatch {
	disposition: string;
	childId: string;
}
export function parseTags(text: string): TagMatch[] {
	return [...text.matchAll(TAG_REGEX)].map((match) => ({ disposition: match[1], childId: match[2] }));
}

export interface ToolResultObs {
	toolName: string;
	isError: boolean;
	text: string;
	/** Present iff exactly one D7 tag line is in `text`. */
	tag?: TagMatch;
	tagCount: number;
}
export function observeToolResult(toolName: string, isError: boolean, text: string): ToolResultObs {
	const tags = parseTags(text);
	return { toolName, isError, text, tagCount: tags.length, ...(tags.length === 1 ? { tag: tags[0] } : {}) };
}

/** One ledger event for a child. `event` e.g. started|resumed|succeeded|failed|acknowledged. */
export interface LedgerObs {
	childId: string;
	event: string;
	disposition?: Disposition;
}
/** A child artifact (persisted session file) observed on disk / in the store. */
export interface StoreObs {
	childId: string;
	exists: boolean;
}
export interface NotificationObs {
	level: string;
	text: string;
}
export interface UiPromptObs {
	title: string;
	message: string;
}
export interface SessionListObs {
	id: string;
}
export interface StdioObs {
	stdout: string;
	stderr: string;
}

export interface FakeLlmControl {
	url: string;
	arm(name: string, steps: StepInput[]): Promise<void>;
	setDefault(steps: StepInput[]): Promise<void>;
	outage(mode: OutageMode, opts?: { status?: number; body?: unknown; scripts?: string[] }): Promise<void>;
	release(script?: string, text?: string): Promise<void>;
	requests(script?: string): Promise<RequestRecord[]>;
	state(): Promise<FakeLlmState>;
	reset(): Promise<void>;
}

export interface StartConfig {
	given: Given;
}

export interface Adapter {
	readonly name: string;
	/** Tiers this adapter can execute; the runner skips scenarios of other tiers. */
	readonly tiers: readonly Tier[];
	/** Per-scenario timeout when the scenario sets none (slow adapters such as the host raise it). */
	readonly defaultTimeoutMs?: number;
	/** When true, UnsupportedByAdapter from ANY scenario (also core) is reported as a skip, not a failure. */
	readonly skipUnsupported?: boolean;
	readonly fake: FakeLlmControl;

	// lifecycle
	start(cfg: StartConfig): Promise<void>;
	stop(): Promise<void>;
	crash(): Promise<void>;
	restart(reason: RestartReason): Promise<void>;
	newSession(): Promise<void>;
	/** Reopen a previously captured parent session file (test harness only; no process restart). */
	switchSession(to: string): Promise<void>;

	// drive
	/** Parent LLM (scripted via the fake default script) calls `spawn` with args. */
	spawn(args: SpawnArgs): Promise<ToolResultObs[]>;
	/** Parent LLM emits these tool calls in one assistant turn (parallel when >1). */
	callTools(calls: { name: string; args?: Record<string, unknown> }[]): Promise<ToolResultObs[]>;
	/** Plain parent prompt; uses the currently armed default script. */
	prompt(text: string): Promise<void>;
	command(name: string, args: string): Promise<void>;
	/** Aborts the in-flight parent turn (and its child). The aborted turn is then an EXPECTED outcome, not a scenario failure. */
	abortCurrent(): Promise<void>;
	setReadonly(on: boolean): Promise<void>;
	setModelAvailable(model: string, available: boolean): Promise<void>;
	setParentModel(model: string): Promise<void>;
	/** Remove a child's persisted artifact from the store (F2). */
	deleteArtifact(childId: string): Promise<void>;
	/** Backdate every child artifact's mtime/atime by `days` (D2: retention has no age limit). */
	ageArtifacts(days: number): Promise<void>;
	setParentTools(names: string[]): Promise<void>;
	navigateBranch(id: string): Promise<void>;

	// observe
	lastToolResult(): ToolResultObs | undefined;
	toolResults(): ToolResultObs[];
	/** Ledger format is not implemented yet: adapters return [] when no ledger exists (never throw). */
	ledger(session?: string): Promise<LedgerObs[]>;
	store(): Promise<StoreObs[]>;
	notifications(): NotificationObs[];
	uiPrompts(): UiPromptObs[];
	sessionList(): Promise<SessionListObs[]>;
	stdio(): StdioObs;
	effects(): Promise<string[]>;
	parentSessionDigest(): Promise<string>;
	/** Stable handle for the active parent session file, usable with `ledger.session`. */
	parentSessionHandle(): string | undefined;
}

/** Thrown by adapters for capabilities outside their tier (host-only steps in-process). */
export class UnsupportedByAdapter extends Error {}
