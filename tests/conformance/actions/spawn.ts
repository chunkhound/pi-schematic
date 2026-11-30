// Spawn family adapter actions: the parent model, model registry and Model Groups config the host
// reports; scripted child sessions behind the real spawn tool's session factory; concurrent spawn
// runs with abort signals; gates on child creation and prompting; and environmental faults. See
// contracts/pi-events/v1/adapter-protocol.md "Spawn family actions".
//
// A scripted child is a test double of pi's child AgentSession, the dependency the spawn tool
// creates. The spawn tool itself, its route resolution, registries, limiter and accounting are the
// real production code; the adapter decides nothing about events.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	createExtensionRuntime,
	SessionManager,
	type AgentSession,
	type createAgentSession,
	type SessionEntry,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createConstraintRegistry, productionConstraintRegistry } from "../../../model-groups/constraints/registry.js";
import { __setSpawnDependenciesForTests } from "../../../spawn/index.js";
import { isThinkingLevel, THINKING_LEVELS } from "../../../thinking-levels.js";
import { testMinContext } from "../../unit/model-groups-constraints-fixture.js";
import { createModelRegistry, testModel } from "../../unit/helpers.js";
import { getTool } from "../../unit/test-host.js";
import { snapshot } from "../payload-probes.js";
import type { Json, JsonObject, Step } from "../protocol.js";
import { objectArg, optionalStringArg, recordOutcome, stringArg, type ActionHandler, type PiWorld } from "../world.js";
import { deliverResetNow, resetNow } from "./reset.js";

type Gate = "factory" | "prompt";

/** One armed child script (adapter-protocol.md "armChild"). */
interface ChildScript {
	name: string;
	factory: "return" | "throw" | "gate";
	sessionId: string | null;
	/** The thinking level the child reports; undefined scripts a child that reports none. */
	thinkingLevel: ModelThinkingLevel | undefined;
	messages: JsonObject[];
	prompt: "resolve" | "reject" | "abortError" | "gate" | "resetThenResolve" | "resetThenReject";
	error: string;
	abort: "ok" | "throws";
	dispose: "ok" | "throws" | "reset" | "resetThrows";
	accounting: "ok" | "throws";
	/** Child tool calls run at the start of its prompt, in order: `{ tool, args }`, or `{ reset: true }` (deliver `/new`). */
	calls: JsonObject[];
}

/** A started spawn run and the gates of its child. */
interface SpawnRun {
	settled: Promise<void>;
	controller: AbortController;
}

interface SpawnHostState {
	scripts: ChildScript[];
	gates: Map<string, Map<Gate, () => void>>;
	runs: Map<string, SpawnRun>;
	installed: boolean;
	registry: typeof productionConstraintRegistry;
}

const hosts = new WeakMap<PiWorld, SpawnHostState>();

function hostState(world: PiWorld): SpawnHostState {
	let state = hosts.get(world);
	if (state === undefined) {
		state = { scripts: [], gates: new Map(), runs: new Map(), installed: false, registry: productionConstraintRegistry };
		hosts.set(world, state);
	}
	return state;
}

function enumArg<T extends string>(step: Step, name: string, values: readonly T[], fallback: T): T {
	const value = optionalStringArg(step, name);
	if (value === undefined) {
		return fallback;
	}
	const found = values.find((candidate) => candidate === value);
	if (found === undefined) {
		throw new Error(`${step.act}: ${name} must be one of ${values.join(", ")}, got ${value}`);
	}
	return found;
}

function arrayArg(step: Step, name: string): JsonObject[] {
	const value = step[name] ?? [];
	if (!Array.isArray(value)) {
		throw new Error(`${step.act}: argument ${name} must be an array`);
	}
	return value.map((item) => {
		if (item === null || typeof item !== "object" || Array.isArray(item)) {
			throw new Error(`${step.act}: each ${name} item must be an object`);
		}
		return item;
	});
}

/** A host model from a fixture's `{ provider, id, input?, reasoning?, thinkingLevelMap? }`. */
function hostModel(value: JsonObject, act: string) {
	if (typeof value.provider !== "string" || typeof value.id !== "string") {
		throw new Error(`${act}: a model needs string provider and id`);
	}
	const input = Array.isArray(value.input) ? value.input.filter((item): item is "text" | "image" => item === "text" || item === "image") : ["text" as const];
	return testModel({
		provider: value.provider,
		id: value.id,
		input,
		reasoning: value.reasoning === true,
		...(typeof value.contextWindow === "number" ? { contextWindow: value.contextWindow } : {}),
	});
}

/** A scripted assistant message: `text` (repeated `repeat` times, default once), `stopReason`, `errorMessage`. */
function assistantMessage(item: JsonObject): AssistantMessage {
	const repeat = typeof item.repeat === "number" ? item.repeat : 1;
	const text = typeof item.text === "string" ? item.text.repeat(repeat) : undefined;
	const stopReason = item.stopReason === "error" || item.stopReason === "aborted" || item.stopReason === "length" ? item.stopReason : "stop";
	return {
		role: "assistant",
		content: text === undefined ? [] : [{ type: "text", text }],
		api: "conformance",
		provider: "conformance",
		model: "conformance-child",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason,
		...(typeof item.errorMessage === "string" ? { errorMessage: item.errorMessage } : {}),
		timestamp: 0,
	};
}

/**
 * The members of pi's child AgentSession that spawn reads (spawn/index.ts, spawn/events.ts and
 * abortChildSession in state.ts); the scripted child implements exactly these. `thinkingLevel`
 * may be undefined, which spawn tolerates (`session.thinkingLevel ?? requested`).
 */
interface ScriptedChildSession extends Pick<AgentSession, "messages" | "sessionId" | "prompt" | "abort" | "dispose"> {
	readonly thinkingLevel: ModelThinkingLevel | undefined;
	readonly sessionManager: Pick<AgentSession["sessionManager"], "getEntries">;
}

/**
 * The one SDK boundary of the spawn test double: the factory must return an AgentSession, while
 * the scripted child implements only `ScriptedChildSession`, the members spawn reads. A member
 * spawn starts reading that the double lacks fails the spawn fixtures (as an undefined call or
 * value), so the narrow interface is kept in step with spawn by the corpus itself.
 */
function asAgentSession(session: ScriptedChildSession): AgentSession {
	// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- documented adapter boundary: the double implements only the members spawn reads
	return session as unknown as AgentSession;
}

/** A child session test double that follows `script`; `gate` registers its release functions. */
function scriptedSession(
	world: PiWorld,
	script: ChildScript,
	gate: (stage: Gate, release: () => void) => void,
	customTools: readonly ToolDefinition[],
): ScriptedChildSession {
	let messages: AssistantMessage[] = [];
	let settlePrompt: (() => void) | undefined;
	const finish = () => {
		messages = script.messages.map(assistantMessage);
	};
	const session: ScriptedChildSession = {
		get messages() {
			return messages;
		},
		get thinkingLevel() {
			return script.thinkingLevel;
		},
		get sessionId() {
			return script.sessionId ?? "";
		},
		// Scripted child tool calls run first; without any, the prompt settles exactly as before.
		prompt: () => (script.calls.length === 0 ? runPrompt() : runChildCalls(world, script, customTools).then(runPrompt)),
		// pi's abort ends a running prompt; a scripted abort settles a gated prompt the same way.
		abort: () => {
			settlePrompt?.();
			return script.abort === "throws" ? Promise.reject(new Error(script.error)) : Promise.resolve();
		},
		dispose: () => {
			if (script.dispose === "reset" || script.dispose === "resetThrows") {
				resetNow(world);
			}
			if (script.dispose === "throws" || script.dispose === "resetThrows") {
				throw new Error(script.error);
			}
		},
		sessionManager: {
			getEntries: (): SessionEntry[] => {
				if (script.accounting === "throws") {
					throw new Error(script.error);
				}
				return [];
			},
		},
	};
	function runPrompt(): Promise<void> {
		switch (script.prompt) {
			case "resolve":
				finish();
				return Promise.resolve();
			case "reject":
				finish();
				return Promise.reject(new Error(script.error));
			case "resetThenResolve":
				resetNow(world);
				finish();
				return Promise.resolve();
			case "resetThenReject":
				resetNow(world);
				finish();
				return Promise.reject(new Error(script.error));
			case "abortError": {
				finish();
				const error = new Error(script.error);
				error.name = "AbortError";
				return Promise.reject(error);
			}
			case "gate":
				return new Promise<void>((resolve) => {
					settlePrompt = () => {
						settlePrompt = undefined;
						finish();
						resolve();
					};
					gate("prompt", settlePrompt);
				});
		}
	}
	return session;
}

/**
 * Run a child's scripted tool calls through the custom tools spawn offered it (the real child
 * notebook tools and readonly bash wrapper), recording each as `child.<script>.<index>`. A tool
 * spawn did not offer is recorded as unavailable, as a filtered child tool is.
 */
async function runChildCalls(world: PiWorld, script: ChildScript, customTools: readonly ToolDefinition[]): Promise<void> {
	for (const [index, call] of script.calls.entries()) {
		if (call.reset === true) {
			resetNow(world);
			continue;
		}
		if (Array.isArray(call.writes)) {
			await runQueuedChildWrites(world, script, customTools, call, index);
			continue;
		}
		const name = typeof call.tool === "string" ? call.tool : "";
		const args = call.args !== null && typeof call.args === "object" && !Array.isArray(call.args) ? call.args : {};
		const tool = customTools.find((candidate) => candidate.name === name);
		await recordOutcome(world, `child.${script.name}.${String(index)}`, async () => {
			if (tool === undefined) {
				return { unavailable: name };
			}
			// The child's tool context: the child session's own (empty) session manager.
			const result = await tool.execute(`child-call-${String(index)}`, args, undefined, undefined, childToolContext(world));
			return { content: result.content, details: result.details };
		});
	}
}

/**
 * A `{ writes: [{ name, content }], whileQueued }` child call: start every child `notebook_write` in
 * the same tick (they queue on the write lock in order), deliver the `whileQueued` reset (`new` or
 * `tree`) synchronously while they wait, then await them, recording `child.<name>.<index>.<n>`.
 */
async function runQueuedChildWrites(
	world: PiWorld,
	script: ChildScript,
	customTools: readonly ToolDefinition[],
	call: JsonObject,
	index: number,
): Promise<void> {
	const tool = customTools.find((candidate) => candidate.name === "notebook_write");
	const writes = Array.isArray(call.writes) ? call.writes : [];
	const started = writes.map((args, n) =>
		recordOutcome(world, `child.${script.name}.${String(index)}.${String(n)}`, async () => {
			if (tool === undefined) {
				return { unavailable: "notebook_write" };
			}
			const params = args !== null && typeof args === "object" && !Array.isArray(args) ? args : {};
			const result = await tool.execute(`child-call-${String(index)}-${String(n)}`, params, undefined, undefined, childToolContext(world));
			return { content: result.content, details: result.details };
		}),
	);
	deliverResetNow(world, call.whileQueued, "armChild.calls");
	await Promise.all(started);
}

/** A child tool's context: the parent host's context with a separate child session (its own session ID). */
function childToolContext(world: PiWorld) {
	return { ...world.ctx(), sessionManager: SessionManager.inMemory(world.cwd, { id: "child-tool-session" }) };
}

/** Install the scripted child session factory (once per adapter instance) and the constraint registry. */
function installFactory(world: PiWorld, state: SpawnHostState): void {
	if (state.installed) {
		return;
	}
	state.installed = true;
	world.onClose(() => {
		__setSpawnDependenciesForTests(null);
	});
	const factory: typeof createAgentSession = (options) => {
		const script = state.scripts.shift();
		if (script === undefined) {
			return Promise.reject(new Error("conformance: no armed child script"));
		}
		const gates = new Map<Gate, () => void>();
		state.gates.set(script.name, gates);
		const register = (stage: Gate, release: () => void) => {
			gates.set(stage, release);
		};
		const customTools = options?.customTools ?? [];
		const result = () => ({
			session: asAgentSession(scriptedSession(world, script, register, customTools)),
			extensionsResult: { extensions: [], errors: [], runtime: createExtensionRuntime() },
		});
		switch (script.factory) {
			case "throw":
				return Promise.reject(new Error(script.error));
			case "return":
				return Promise.resolve(result());
			case "gate":
				return new Promise((resolve) => {
					register("factory", () => {
						resolve(result());
					});
				});
		}
	};
	__setSpawnDependenciesForTests({ sessionFactory: factory, constraintRegistry: state.registry });
}

/**
 * The host configuration spawn reads: `parentModel` (`ctx.model`; null for none), `models` (the
 * `ctx.modelRegistry` catalog, `auth: false` for a model without configured auth), `modelGroups`
 * (the global Model Groups config the next session start loads) and `constraints`
 * (`"production"`, or `"with-test-min-context"` to add a tests-only scalar constraint that can
 * be unsatisfied without a modality violation).
 */
const spawnHost: ActionHandler = (world, step) => {
	const state = hostState(world);
	if (enumArg(step, "constraints", ["production", "with-test-min-context"], "production") === "with-test-min-context") {
		state.registry = createConstraintRegistry([...productionConstraintRegistry.descriptors, testMinContext]);
	}
	const parent = step.parentModel;
	world.hostModel = parent === undefined || parent === null ? undefined : hostModel(objectArg(step, "parentModel"), step.act);
	const catalog = arrayArg(step, "models").map((item) => ({ model: hostModel(item, step.act), auth: item.auth !== false }));
	world.hostModelRegistry = createModelRegistry({
		find: (provider, id) => catalog.find(({ model }) => model.provider === provider && model.id === id)?.model,
		hasConfiguredAuth: (model) => catalog.some((entry) => entry.auth && entry.model.provider === model.provider && entry.model.id === model.id),
	});
	// Always a fresh agent directory: a session start with a registry loads global Model Groups
	// from it, never from the real user configuration.
	const agentDir = mkdtempSync(join(tmpdir(), "pi-schematic-conformance-agent-"));
	if (step.modelGroups !== undefined) {
		mkdirSync(join(agentDir, "pi-schematic"), { recursive: true });
		writeFileSync(join(agentDir, "pi-schematic", "model-groups.json"), JSON.stringify({ version: 2, groups: objectArg(step, "modelGroups") }));
	}
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	world.onClose(() => {
		if (previous === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previous;
		}
		rmSync(agentDir, { recursive: true, force: true });
	});
	state.installed = false;
	installFactory(world, state);
	return Promise.resolve();
};

/** An optional `thinkingLevel` argument: one of pi's thinking levels. */
function thinkingLevelArg(step: Step): ModelThinkingLevel | undefined {
	const value = optionalStringArg(step, "thinkingLevel");
	if (value !== undefined && !isThinkingLevel(value)) {
		throw new Error(`${step.act}: thinkingLevel must be one of ${THINKING_LEVELS.join(", ")}, got ${value}`);
	}
	return value;
}

/** Arm the next child session the spawn tool's factory creates (FIFO). */
const armChild: ActionHandler = (world, step) => {
	const state = hostState(world);
	installFactory(world, state);
	const sessionId = step.sessionId === null ? null : (optionalStringArg(step, "sessionId") ?? `child-${String(state.scripts.length + 1)}`);
	state.scripts.push({
		name: stringArg(step, "name"),
		factory: enumArg(step, "factory", ["return", "throw", "gate"], "return"),
		sessionId,
		thinkingLevel: thinkingLevelArg(step),
		messages: arrayArg(step, "messages"),
		prompt: enumArg(step, "prompt", ["resolve", "reject", "abortError", "gate", "resetThenResolve", "resetThenReject"], "resolve"),
		error: optionalStringArg(step, "error") ?? "scripted child failure",
		abort: enumArg(step, "abort", ["ok", "throws"], "ok"),
		dispose: enumArg(step, "dispose", ["ok", "throws", "reset", "resetThrows"], "ok"),
		accounting: enumArg(step, "accounting", ["ok", "throws"], "ok"),
		calls: arrayArg(step, "calls"),
	});
	return Promise.resolve();
};

/** The spawn result as the tool action records it. */
function resultView(result: { content: unknown; details: unknown; terminate?: unknown }): Json {
	return snapshot({ content: result.content, details: result.details, terminate: result.terminate ?? null });
}

/**
 * Start the spawn tool without awaiting it. `abort: "before"` aborts its signal first;
 * `onUpdate: "throws"` passes an update callback that throws. The outcome is recorded under
 * `tool.<callId>` once it settles (`awaitSpawn`).
 */
const startSpawn: ActionHandler = async (world, step) => {
	const state = hostState(world);
	const callId = stringArg(step, "callId");
	const args = objectArg(step, "args");
	const controller = new AbortController();
	if (optionalStringArg(step, "abort") === "before") {
		controller.abort(new Error("conformance abort"));
	}
	const onUpdate =
		optionalStringArg(step, "onUpdate") === "throws"
			? () => {
					throw new Error("conformance: update failed");
				}
			: undefined;
	const as = optionalStringArg(step, "as") ?? `tool.${callId}`;
	const settled = recordOutcome(world, as, async () =>
		resultView(await getTool(world.pi, "spawn").execute(callId, args, controller.signal, onUpdate, world.ctx())),
	);
	state.runs.set(callId, { settled, controller });
	await drain();
};

/** Let every queued continuation run, so a started spawn reaches its next pending gate. */
function drain(): Promise<void> {
	return new Promise<void>((resolve) => {
		setImmediate(resolve);
	});
}

function runOf(world: PiWorld, step: Step): SpawnRun {
	const callId = stringArg(step, "callId");
	const run = hostState(world).runs.get(callId);
	if (run === undefined) {
		throw new Error(`${step.act}: no started spawn ${callId}`);
	}
	return run;
}

/** Abort a started spawn's tool signal. */
const abortSpawn: ActionHandler = async (world, step) => {
	runOf(world, step).controller.abort(new Error("conformance abort"));
	await drain();
};

/** Wait until a started spawn settled. */
const awaitSpawn: ActionHandler = async (world, step) => {
	await runOf(world, step).settled;
};

/** Release a child's gate: `stage` `factory` (the factory returns it) or `prompt` (its prompt ends). */
const releaseChild: ActionHandler = async (world, step) => {
	const name = stringArg(step, "child");
	const stage = enumArg<Gate>(step, "stage", ["factory", "prompt"], "prompt");
	const release = hostState(world).gates.get(name)?.get(stage);
	if (release === undefined) {
		throw new Error(`${step.act}: child ${name} has no pending ${stage} gate`);
	}
	release();
	await drain();
};

/** Arm an environmental fault in the tool registry or the registered tool's parent-thinking read. */
const fault: ActionHandler = (world, step) => {
	const name = enumArg(step, "name", ["tool-registry-throws", "thinking-getter-throws"], "tool-registry-throws");
	Object.defineProperty(world.pi, name === "tool-registry-throws" ? "getAllTools" : "getThinkingLevel", {
		configurable: true,
		writable: true,
		value: () => {
			throw new Error(name === "tool-registry-throws" ? "conformance fault: tool registry unavailable" : "conformance fault: thinking unavailable");
		},
	});
	return Promise.resolve();
};

/**
 * Abort a started spawn's signal and deliver `/new` synchronously in the given `order`
 * (`["abort", "reset"]` or `["reset", "abort"]`), within one tick, before either continuation runs.
 */
const abortResetRace: ActionHandler = async (world, step) => {
	const run = runOf(world, step);
	const order = step.order;
	if (!Array.isArray(order) || order.length !== 2 || !order.includes("abort") || !order.includes("reset")) {
		throw new Error(`${step.act}: order must be ["abort", "reset"] or ["reset", "abort"]`);
	}
	for (const item of order) {
		if (item === "abort") {
			run.controller.abort(new Error("conformance abort"));
		} else {
			resetNow(world);
		}
	}
	await drain();
};

export const SPAWN_ACTIONS: Record<string, ActionHandler> = {
	abortResetRace,
	spawnHost,
	armChild,
	startSpawn,
	abortSpawn,
	awaitSpawn,
	releaseChild,
	fault,
};
