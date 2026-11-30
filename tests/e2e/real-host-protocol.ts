/**
 * real-host-protocol.ts — the contract between the real-host harness
 * (`real-host.ts`) and the probe extension the harness loads into pi
 * (`real-host-probe.ts`).
 *
 * Both sides import this module: the harness in a Vitest worker, the
 * probe inside the pi process under jiti. It imports no pi runtime code, only
 * types and the handoff message builder, so it loads in either environment.
 */

import type { JsonObject, JsonValue, ToolCall, Usage } from "@earendil-works/pi-ai";
import { buildNextUserMessage } from "../../handoff/format.js";

/** Provider, API and model the probe registers and the harness selects. */
export const PROBE_PROVIDER = "schematic-e2e";
const PROBE_API = "schematic-e2e-api";
export const PROBE_MODEL_ID = "schematic-e2e-model";
/** Context window of the probe model, which pi's threshold compaction measures usage against. */
export const PROBE_CONTEXT_WINDOW = 200000;

/** Cost of a model call the probes report as free. */
export const ZERO_COST: Usage["cost"] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

/** Provider fields both probes register; each probe adds its models and `streamSimple`. */
export const PROBE_PROVIDER_FIELDS = { api: PROBE_API, apiKey: "test-key", baseUrl: "http://localhost.invalid" };

/** Model fields both probes register; each probe adds its model `name`. */
export const PROBE_MODEL_FIELDS = {
	id: PROBE_MODEL_ID,
	reasoning: false,
	input: ["text" as const],
	cost: ZERO_COST,
	contextWindow: PROBE_CONTEXT_WINDOW,
	maxTokens: 1024,
};

/** Text of every model reply in a spawned child session (`real-host-child-probe.ts`). */
export const CHILD_REPLY_TEXT = "child reply";

/**
 * A spawn prompt containing this marker makes every child reply carry no content,
 * so spawn returns an error result with the text "Child agent produced no output." after the child spent `CHILD_USAGE`.
 */
export const CHILD_EMPTY_REPLY_MARKER = "[child-empty-reply]";

/**
 * A spawn prompt containing this marker makes the child's model call kill the whole pi process
 * (SIGKILL, no shutdown handlers) while the child is live: an abrupt process exit mid-lifecycle.
 */
export const CHILD_EXIT_PROCESS_MARKER = "[child-exit-process]";

/** Usage of every model reply in a spawned child session (`real-host-child-probe.ts`). */
export const CHILD_USAGE: Usage = {
	input: 1234,
	output: 56,
	cacheRead: 7,
	cacheWrite: 8,
	totalTokens: 1305,
	cost: { input: 0.25, output: 0.5, cacheRead: 0.125, cacheWrite: 0.0625, total: 0.9375 },
};

/** File the probe appends its JSON records to; the harness reads and validates them. */
export const PROBE_LOG_ENV_VAR = "PI_SCHEMATIC_E2E_PROBE_LOG";

/** File the public-event observer (`real-host-events-observer.ts`) appends its JSON records to. */
export const EVENTS_LOG_ENV_VAR = "PI_SCHEMATIC_E2E_EVENTS_LOG";

/**
 * The channels the observer subscribes to: the eleven `schematic:*` channels of contract
 * pi-events/v1 (the e2e suite checks this list against the contract manifest), plus the probe's
 * own bus-ping channel, which proves delivery across extensions on the real bus.
 */
export const OBSERVED_EVENT_CHANNELS = [
	"schematic:handoff",
	"schematic:handoff_request",
	"schematic:watchdog",
	"schematic:spawn_attempt_start",
	"schematic:spawn_end",
	"schematic:notebook",
	"schematic:readonly",
	"schematic:readonly_guard",
	"schematic:model_groups_loaded",
	"schematic:model_groups_changed",
	"schematic:frontmatter",
] as const;

/** A channel outside the schematic namespace the probe emits on through `/e2e-events-ping`. */
export const PROBE_PING_CHANNEL = "pi-schematic-e2e:bus-ping";

/**
 * Observer behaviors (conformance adapter protocol §6) the observer attaches after its transport
 * recorder, as a JSON array of `ObserverBehaviorSpec`; unset or empty attaches none.
 */
export const EVENTS_OBSERVERS_ENV_VAR = "PI_SCHEMATIC_E2E_EVENTS_OBSERVERS";

/** One observer behavior the real-host observer attaches. */
export interface ObserverBehaviorSpec {
	behavior: "recorder" | "thrower" | "mutator" | "retainer" | "async-gated";
	/** Mutator only: JSON-pointer paths it tries to change ("" is the payload root). */
	targets?: string[];
}

/** A persisted branch entry without content, as the observer reads it when an event is delivered. */
export interface BranchEntryView {
	type: string;
	customType?: string;
	/** `details.handoffId` of a handoff cut or successor. */
	handoffId?: string;
}

/** Observer command names, without the leading slash. */
export const EVENTS_COMMAND = {
	/** Record the async gates still pending for events since the previous step end. */
	stepEnd: "e2e-events-step-end",
	/** Open every async gate, then record what each retainer still holds. */
	release: "e2e-events-release",
} as const;

/**
 * One line of the observer log: its subscription; per delivery, the transport recorder's `event`
 * and `evidence`; per observer behavior, what it saw (`view`), its mutation attempts, async gates
 * (`gated`), and after release what a retainer still holds (`retained`); and step-end reports.
 */
export type ObservedEventRecord =
	| { kind: "subscribed"; channels: string[] }
	| { kind: "event"; seq: number; channel: string; payload: JsonValue; deepFrozen: boolean }
	| { kind: "evidence"; seq: number; identity: number; unfrozenPaths: string[]; branch: BranchEntryView[] | null }
	| { kind: "view"; seq: number; observer: number; view: JsonValue }
	| { kind: "mutation"; seq: number; observer: number; path: string; accepted: boolean }
	| { kind: "gated"; seq: number }
	| { kind: "retained"; seq: number; observer: number; view: JsonValue }
	| { kind: "stepEnd"; through: number; pending: Record<string, number> };

/** Status key the probe reports each `/e2e-barrier` outcome under, as a JSON `BarrierReport`. */
export const PROBE_BARRIER_STATUS_KEY = "schematic-e2e-barrier";

/** Probe command names as `pi.registerCommand` takes them, without the leading slash. */
export const PROBE_COMMAND = {
	script: "e2e-script",
	barrier: "e2e-barrier",
	tree: "e2e-tree",
	turn: "e2e-turn",
	dropNextCut: "e2e-drop-next-cut",
	dropNextSuccessor: "e2e-drop-next-successor",
	compactAfterNextCut: "e2e-compact-after-next-cut",
	dropNotebookRewriteAtNextCut: "e2e-drop-notebook-rewrite-at-next-cut",
	abortAfterHandoff: "e2e-abort-after-handoff",
	tools: "e2e-tools",
	eventsPing: "e2e-events-ping",
	newSession: "e2e-new",
} as const;

/** Heading the successor message opens with, read off the production builder. */
export const NEXT_INSTRUCTION_PREFIX = buildNextUserMessage({ nextInstruction: "x" }).split("\n")[0];

/** One scripted tool call; `id` fixes its tool call ID (the probe assigns one otherwise). */
export interface ScriptedCall {
	name: string;
	arguments: ToolCall["arguments"];
	id?: string;
}

/** A provider error the model call ends with; pi retries it when retry is enabled and `error` matches a retryable pattern. */
interface ScriptedError {
	error: string;
}

/** A text reply that reports `inputTokens` of context usage in place of the probe's default. */
interface ScriptedReply {
	text: string;
	inputTokens: number;
}

/** Several tool calls the model makes in one assistant message, in order. */
interface ScriptedBatch {
	calls: ScriptedCall[];
}

/** One scripted model response: what `/e2e-script` arms, one per model call of the run, and what the log carries. */
export type ScriptedStep = ScriptedCall | ScriptedBatch | ScriptedError | ScriptedReply;

/** One line of the probe log. */
export type ProbeRecord =
	| { kind: "request"; step: number; calls: ScriptedStep[] | null; texts: string[] }
	| { kind: "compact"; entryId: string }
	| { kind: "cut"; handoffId: string; dropped: boolean }
	| { kind: "tools"; names: string[] }
	| { kind: "bashResult"; toolCallId: string; isError: boolean; text: string; structuredOutput: string | null };

/**
 * Outcome of `/e2e-barrier <id> <deadlineMs>`: `failure` is null once nothing is outstanding,
 * or the reason the barrier gave up, naming every outstanding item.
 */
export interface BarrierReport {
	id: number;
	failure: string | null;
}

/** Fail on a record the probe should never have written; `line` is the raw log line. */
function malformed(line: string, reason: string): never {
	throw new Error(`Probe log line is malformed (${reason}): ${line}`);
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonValue(value: unknown): value is JsonValue {
	return (
		value === null ||
		typeof value === "boolean" ||
		typeof value === "number" ||
		typeof value === "string" ||
		(Array.isArray(value) && value.every(isJsonValue)) ||
		isJsonRecord(value)
	);
}

function isJsonRecord(value: unknown): value is JsonObject {
	return isJsonObject(value) && Object.values(value).every(isJsonValue);
}

function requireStep(record: Record<string, unknown>, field: string, line: string): number {
	const value = record[field];
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		malformed(line, `${field} is not a step count: ${JSON.stringify(value)}`);
	}
	return value;
}

function requireString(record: Record<string, unknown>, field: string, line: string): string {
	const value = record[field];
	if (typeof value !== "string") {
		malformed(line, `${field} is not a string: ${JSON.stringify(value)}`);
	}
	return value;
}

function requireBoolean(record: Record<string, unknown>, field: string, line: string): boolean {
	const value = record[field];
	if (typeof value !== "boolean") {
		malformed(line, `${field} is not a boolean: ${JSON.stringify(value)}`);
	}
	return value;
}

function requireStringArray(record: Record<string, unknown>, field: string, line: string): string[] {
	const value = record[field];
	if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string")) {
		malformed(line, `${field} is not a string array: ${JSON.stringify(value)}`);
	}
	return value;
}

function parseScriptedCall(value: unknown, fail: (reason: string) => never): ScriptedCall {
	if (!isJsonObject(value)) {
		fail(`not an object: ${JSON.stringify(value)}`);
	}
	const { name, arguments: callArguments, id, ...rest } = value;
	if (typeof name !== "string" || name === "") {
		fail(`no name: ${JSON.stringify(value)}`);
	}
	if (!isJsonRecord(callArguments)) {
		fail(`no arguments object: ${JSON.stringify(value)}`);
	}
	if (id !== undefined && (typeof id !== "string" || id === "")) {
		fail(`id is not a non-empty string: ${JSON.stringify(value)}`);
	}
	if (Object.keys(rest).length > 0) {
		fail(`a call step takes only name, arguments and id: ${JSON.stringify(value)}`);
	}
	return id === undefined ? { name, arguments: callArguments } : { name, arguments: callArguments, id };
}

/**
 * One scripted step, parsed strictly: an object with `error` is a `ScriptedError`, one with `text`
 * a `ScriptedReply`, one with `calls` a `ScriptedBatch`, any other a `ScriptedCall`. `fail` throws
 * with the reason.
 */
export function parseScriptedStep(value: unknown, fail: (reason: string) => never): ScriptedStep {
	if (!isJsonObject(value)) {
		fail(`not an object: ${JSON.stringify(value)}`);
	}
	if ("error" in value) {
		const { error, ...rest } = value;
		if (typeof error !== "string" || error === "") {
			fail(`error is not a non-empty string: ${JSON.stringify(value)}`);
		}
		if (Object.keys(rest).length > 0) {
			fail(`an error step takes no other field: ${JSON.stringify(value)}`);
		}
		return { error };
	}
	if ("text" in value) {
		const { text, inputTokens, ...rest } = value;
		if (typeof text !== "string") {
			fail(`text is not a string: ${JSON.stringify(value)}`);
		}
		if (typeof inputTokens !== "number" || !Number.isInteger(inputTokens) || inputTokens <= 0) {
			fail(`inputTokens is not a positive integer: ${JSON.stringify(value)}`);
		}
		if (Object.keys(rest).length > 0) {
			fail(`a reply step takes only text and inputTokens: ${JSON.stringify(value)}`);
		}
		return { text, inputTokens };
	}
	if ("calls" in value) {
		const { calls, ...rest } = value;
		if (!Array.isArray(calls) || calls.length === 0) {
			fail(`calls is not a non-empty array: ${JSON.stringify(value)}`);
		}
		if (Object.keys(rest).length > 0) {
			fail(`a batch step takes only calls: ${JSON.stringify(value)}`);
		}
		return { calls: calls.map((call: unknown, index) => parseScriptedCall(call, (reason) => fail(`calls[${index}]: ${reason}`))) };
	}
	return parseScriptedCall(value, fail);
}

/** A request record's `calls`: the armed script, or null when no script was armed. */
function requireScriptedCalls(value: unknown, line: string): ScriptedStep[] | null {
	if (value === null) {
		return null;
	}
	if (!Array.isArray(value)) {
		malformed(line, `calls is neither an array nor null: ${JSON.stringify(value)}`);
	}
	return value.map((step: unknown, index) => parseScriptedStep(step, (reason) => malformed(line, `calls[${index}]: ${reason}`)));
}

/** Parse one probe-log line; throws on an unknown kind or a record missing a required field. */
export function parseProbeRecord(line: string): ProbeRecord {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`Probe log line is not JSON (${detail}): ${line}`, { cause: error });
	}
	if (!isJsonObject(parsed)) {
		throw new Error(`Probe log line is not a record: ${line}`);
	}
	switch (parsed.kind) {
		case "request":
			return {
				kind: "request",
				step: requireStep(parsed, "step", line),
				calls: requireScriptedCalls(parsed.calls, line),
				texts: requireStringArray(parsed, "texts", line),
			};
		case "compact":
			return { kind: "compact", entryId: requireString(parsed, "entryId", line) };
		case "cut":
			return {
				kind: "cut",
				handoffId: requireString(parsed, "handoffId", line),
				dropped: requireBoolean(parsed, "dropped", line),
			};
		case "tools":
			return { kind: "tools", names: requireStringArray(parsed, "names", line) };
		case "bashResult": {
			const { structuredOutput } = parsed;
			if (structuredOutput !== null && typeof structuredOutput !== "string") {
				malformed(line, `structuredOutput is neither a string nor null: ${JSON.stringify(structuredOutput)}`);
			}
			return {
				kind: "bashResult",
				toolCallId: requireString(parsed, "toolCallId", line),
				isError: requireBoolean(parsed, "isError", line),
				text: requireString(parsed, "text", line),
				structuredOutput,
			};
		}
		default:
			throw new Error(`Probe log line has an unknown kind ${JSON.stringify(parsed.kind)}: ${line}`);
	}
}

/** Parse the status text of a `PROBE_BARRIER_STATUS_KEY` status; throws on anything but a `BarrierReport`. */
export function parseBarrierReport(text: string): BarrierReport {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`Barrier report is not JSON (${detail}): ${text}`, { cause: error });
	}
	if (!isJsonObject(parsed)) {
		throw new Error(`Barrier report is not a record: ${text}`);
	}
	const { id, failure } = parsed;
	if (typeof id !== "number" || !Number.isInteger(id) || id < 1) {
		throw new Error(`Barrier report id is not a positive integer: ${text}`);
	}
	if (failure !== null && typeof failure !== "string") {
		throw new Error(`Barrier report failure is neither a string nor null: ${text}`);
	}
	return { id, failure };
}

/** `handoffId` of a handoff cut written in a turn_end boundary, or null for any other entry or draft. */
export function cutHandoffId(entry: { type: string; details?: unknown }): string | null {
	if (entry.type !== "compaction" || !isJsonObject(entry.details)) {
		return null;
	}
	const handoffId = entry.details.handoffId;
	return typeof handoffId === "string" ? handoffId : null;
}

function branchEntryOf(entry: Record<string, unknown>): BranchEntryView {
	const { type, customType, handoffId } = entry;
	return {
		type: String(type),
		...(typeof customType === "string" ? { customType } : {}),
		...(typeof handoffId === "string" ? { handoffId } : {}),
	};
}

/** Parse one line of the observer log; throws, quoting the line, on a malformed record. */
export function parseObservedEventRecord(line: string): ObservedEventRecord {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`Observer log line is not JSON (${detail}): ${line}`, { cause: error });
	}
	if (!isJsonObject(parsed)) {
		throw new Error(`Observer log line is not a record: ${line}`);
	}
	const fail = (): never => {
		throw new Error(`Observer log line is not an observer record: ${line}`);
	};
	const integer = (field: string): number => {
		const value = parsed[field];
		return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fail();
	};
	const json = (field: string): JsonValue => {
		const value = parsed[field];
		return isJsonValue(value) ? value : fail();
	};
	switch (parsed.kind) {
		case "subscribed":
			return { kind: "subscribed", channels: requireStringArray(parsed, "channels", line) };
		case "event":
			return {
				kind: "event",
				seq: integer("seq"),
				channel: requireString(parsed, "channel", line),
				payload: json("payload"),
				deepFrozen: requireBoolean(parsed, "deepFrozen", line),
			};
		case "evidence": {
			const branch = parsed.branch;
			if (branch !== null && !(Array.isArray(branch) && branch.every((entry) => isJsonObject(entry) && typeof entry.type === "string"))) {
				return fail();
			}
			return {
				kind: "evidence",
				seq: integer("seq"),
				identity: integer("identity"),
				unfrozenPaths: requireStringArray(parsed, "unfrozenPaths", line),
				branch: branch === null ? null : branch.map((entry: Record<string, unknown>) => branchEntryOf(entry)),
			};
		}
		case "view":
		case "retained":
			return { kind: parsed.kind, seq: integer("seq"), observer: integer("observer"), view: json("view") };
		case "mutation":
			return {
				kind: "mutation",
				seq: integer("seq"),
				observer: integer("observer"),
				path: requireString(parsed, "path", line),
				accepted: requireBoolean(parsed, "accepted", line),
			};
		case "gated":
			return { kind: "gated", seq: integer("seq") };
		case "stepEnd": {
			const pending = parsed.pending;
			if (!isJsonObject(pending) || !Object.values(pending).every((value) => typeof value === "number")) {
				return fail();
			}
			return { kind: "stepEnd", through: integer("through"), pending: Object.fromEntries(Object.entries(pending).map(([key, value]) => [key, Number(value)])) };
		}
		default:
			return fail();
	}
}
