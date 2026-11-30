// Scenario DSL types (mirror of schema/scenario.schema.json). Design: 04-test-plan.md §4.
import type { StepInput } from "../../fake-llm/server.js";

export type Tier = "core" | "host";
export type Disposition = "resumeEligible" | "remediationRequired" | "terminal";
export type RestartReason = "startup" | "resume" | "reload" | "fork";
export type OutageMode = "off" | "http" | "refuse" | "hang";

export interface Given {
	parent?: { persisted?: boolean; model?: string; tools?: string[] };
	/** Named fake-LLM scripts, bound by `⟦script:NAME⟧` in a child prompt. */
	scripts?: Record<string, StepInput[]>;
	/** Scripts that may legitimately finish with unserved steps. */
	allowUnconsumed?: string[];
	/** Armed on the fake server's default script before any step runs. */
	defaultScript?: StepInput[];
	ui?: { present?: boolean; confirmAnswer?: "yes" | "no" | "none" };
	/** provider/model -> available. Default: everything available. */
	modelAvailability?: Record<string, boolean | undefined>;
	/** Model Group name -> list of provider/model[:thinking]. */
	groups?: Record<string, string[]>;
	/** pi retry settings; default disabled (retry.enabled=false, provider.maxRetries=0). */
	retries?: { enabled: boolean; maxRetries?: number; providerMaxRetries?: number };
}

export interface SpawnArgs {
	prompt?: string;
	resume?: string;
	group?: string;
	thinking?: string;
	[k: string]: unknown;
}
interface SpawnStep extends SpawnArgs {
	background?: string;
}
interface LlmToolStep {
	name: string;
	args?: Record<string, unknown>;
	background?: string;
}

export type Step =
	| { spawn: SpawnStep }
	| { llmTool: LlmToolStep }
	| { prompt: { text: string; script?: StepInput[]; background?: string } }
	| { join: string }
	| { waitFor: { openStreams?: number; requests?: number; script?: string; effect?: string; timeoutMs?: number } }
	| { command: { name: string; args?: string; allowError?: boolean } }
	| { abort: Record<string, never> | null }
	| { outage: { mode: OutageMode; status?: number; body?: unknown; /** Only these fake-LLM scripts are affected (`default` = parent). */ scripts?: string[] } }
	| { release: { script?: string; text?: string } | null }
	| { capture: { var: string; from: string } }
	| { expect: Assertion }
	| { setParentTools: string[] }
	| { navigateBranch: string }
	| { mark: string }
	| { crash: Record<string, never> | null }
	| { restart: { reason: RestartReason } }
	| { newSession: Record<string, never> | null }
	| { switchSession: { to: string } }
	| { setReadonly: boolean }
	| { setModelAvailable: { model: string; available: boolean } }
	| { setParentModel: string }
	| { deleteArtifact: { child: string } }
	| { ageArtifacts: { days: number } }
	| { parallel: ({ spawn: SpawnStep } | { llmTool: LlmToolStep })[] };

export type StrList = string | string[];
export interface RequestCheck {
	/** Only consider requests made after `mark: <name>`. */
	since?: string;
	/** Fake-server script name; for `requests` required. */
	script?: string;
	count?: number;
	/** Which request the content checks apply to (default -1 = last). */
	index?: number;
	lastUserContains?: StrList;
	lastUserNotContains?: StrList;
	toolResultContains?: StrList;
	anyMessage?: { role?: string; contains?: string; matches?: string };
	noMessage?: { role?: string; contains?: string; matches?: string };
	model?: string;
	reasoningEffort?: string | null;
	toolsInclude?: string[];
	toolsExclude?: string[];
}
export interface ToolResultMatch {
	isError?: boolean;
	contains?: StrList;
	tag?: "none" | "exactlyOne";
}
export type Assertion =
	| { effects: { equals?: string[]; contains?: string[]; count?: number } }
	| { ledger: { session?: string; child?: string; events?: string[]; includes?: string[]; empty?: boolean } }
	| { store: { child?: string; exists?: boolean; count?: number } }
	| { requests: RequestCheck }
	| { parentRequests: Omit<RequestCheck, "script"> }
	| {
			lastToolResult: {
				isError?: boolean;
				tag?: "none" | "exactlyOne" | { disposition: Disposition; childId: string; ownLine?: boolean };
				contains?: StrList;
				notContains?: StrList;
				matches?: string;
				notMatches?: string;
				maxLength?: number;
			};
	  }
	| { toolResults: { of: string; each?: ToolResultMatch; any?: ToolResultMatch; count?: number } }
	| { sessionList: { child?: string; absent?: boolean; count?: number } }
	| { stdio: { empty: boolean } }
	| { notifications: { contains?: { level?: string; text: string }[]; none?: boolean; count?: number; since?: string } }
	| { uiPrompts: { count?: number; each?: { titleContains?: string; messageContains?: string }; any?: { titleContains?: string; messageContains?: string } } }
	| { parentSessionDigest: { unchangedSince: string } }
	| { noRequests: { script?: string; since?: string } }
	/** Fake-LLM saw at least this many chat requests in flight simultaneously (peak since scenario start). */
	| { peakConcurrency: { atLeast: number } }
	/** Passes if at least one complete alternative assertion group passes. */
	| { anyOf: Assertion[][] };

export interface Scenario {
	id: string;
	matrix?: { case: (Record<string, unknown> & { name: string })[] };
	title?: string;
	/** Requirement ids (R-*) this scenario covers; at least one. */
	requirements: string[];
	tier?: Tier;
	timeoutMs?: number;
	given?: Given;
	when: Step[];
	then: Assertion[];
}
