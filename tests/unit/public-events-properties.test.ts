// Generated action schedules for the pi-events/v1 contract (PROP in
// contracts/pi-events/v1/coverage.json, supplementary to the fixed corpus). fast-check draws seeded schedules of handoff staging/settlement, requests,
// context hooks, spawns, notebook writes/reads, readonly toggles and /tree or /new resets; each
// schedule becomes an ordinary portable fixture (JSON steps only) run on the deterministic adapter
// with the same runner and oracle as the corpus. Properties:
//
// - lifecycle uniqueness: every lifecycle has at most one start, exactly one terminal (a final /new
//   closes whatever is still open) and no start after its terminal; strict schemas on every event;
// - state/event agreement: event counts match the operations that actually succeeded (tool
//   outcomes), and the final readonly fact matches the final readonly status;
// - nonnegative metrics: every number in every payload is finite and nonnegative;
// - privacy: no sentinel planted in page names, bodies, topics, instructions, contexts, prompts,
//   answers or errors reaches a payload value or key.
//
// A failing schedule is shrunk by fast-check and written as a language-neutral fixture (to
// PI_EVENTS_PROP_FAILURE_DIR, default the OS temp directory) so it can be added to
// contracts/pi-events/v1/fixtures/common/ with hand-checked expectations. The seed is fixed for
// reproducible CI; PI_EVENTS_PROP_SEED and PI_EVENTS_PROP_RUNS explore further.

import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { expect, test } from "vitest";
import type { ModeTrace } from "../conformance/oracle.js";
import { createPiDeterministicAdapter } from "../conformance/pi-adapter.js";
import type { Fixture, Json, Step } from "../conformance/protocol.js";
import { runFixture } from "../conformance/runner.js";

const SEED = Number(process.env.PI_EVENTS_PROP_SEED ?? "119");
const RUNS = Number(process.env.PI_EVENTS_PROP_RUNS ?? "100");
const SENTINELS = ["SENTINEL-PROP", "秘密", "😀"];
const U = "秘密✓😀";
const PAGES = ["a", "b", "c"] as const;

/** One generated action; `toSteps` turns it into portable fixture steps. */
type Action =
	| { kind: "write"; page: number; big: boolean }
	| { kind: "read"; page: number }
	| { kind: "index" }
	| { kind: "topic"; page: number }
	| { kind: "requestHandoff" }
	| { kind: "stageHandoff"; withInstruction: boolean }
	| { kind: "handoffRound"; withInstruction: boolean; drop: "none" | "boundary" | "successor"; settleBy: "turnStart" | "settle" }
	| { kind: "endTurn"; drop: "none" | "boundary" | "successor" }
	| { kind: "turnStart" }
	| { kind: "settle" }
	| { kind: "contextHook" }
	| { kind: "usage"; percent: number }
	| { kind: "spawn"; outcome: "success" | "reject" | "error" }
	| { kind: "readonly" }
	| { kind: "tree" }
	| { kind: "new" }
	| { kind: "clock"; ms: number };

const page = fc.integer({ min: 0, max: PAGES.length - 1 });
const action: fc.Arbitrary<Action> = fc.oneof(
	fc.record({ kind: fc.constant("write" as const), page, big: fc.boolean() }),
	fc.record({ kind: fc.constant("read" as const), page }),
	fc.constant<Action>({ kind: "index" }),
	fc.record({ kind: fc.constant("topic" as const), page }),
	fc.constant<Action>({ kind: "requestHandoff" }),
	fc.record({ kind: fc.constant("stageHandoff" as const), withInstruction: fc.boolean() }),
	fc.record({
		kind: fc.constant("handoffRound" as const),
		withInstruction: fc.boolean(),
		drop: fc.constantFrom("none" as const, "boundary" as const, "successor" as const),
		settleBy: fc.constantFrom("turnStart" as const, "settle" as const),
	}),
	fc.record({ kind: fc.constant("endTurn" as const), drop: fc.constantFrom("none" as const, "boundary" as const, "successor" as const) }),
	fc.constant<Action>({ kind: "turnStart" }),
	fc.constant<Action>({ kind: "settle" }),
	fc.constant<Action>({ kind: "contextHook" }),
	fc.record({ kind: fc.constant("usage" as const), percent: fc.constantFrom(5, 30, 55, 75) }),
	fc.record({ kind: fc.constant("spawn" as const), outcome: fc.constantFrom("success" as const, "reject" as const, "error" as const) }),
	fc.constant<Action>({ kind: "readonly" }),
	fc.constant<Action>({ kind: "tree" }),
	fc.constant<Action>({ kind: "new" }),
	fc.record({ kind: fc.constant("clock" as const), ms: fc.integer({ min: 1, max: 50 }) }),
);

/** The portable fixture for one schedule. Handoff calls staged in a turn are reported at its endTurn. */
function toFixture(actions: Action[]): Fixture {
	let n = 0;
	let turnCalls: string[] = [];
	const steps: Step[] = [
		{ act: "sandboxBackend", backend: "none" },
		{ act: "spawnHost", parentModel: { provider: "prov", id: "parent-model", input: ["text"] } },
		{ act: "sessionStart" },
	];
	for (const item of actions) {
		const id = `${item.kind}-${String(++n)}`;
		switch (item.kind) {
			case "write":
				steps.push({
					act: "notebookWrites",
					writes: [
						item.big
							? { callId: id, page: `SENTINEL-PROP-${PAGES[item.page]}-${U}`, generate: { prefix: `SENTINEL-PROP-${U}`, line: "é", repeat: 25_601, join: "" } }
							: { callId: id, page: `SENTINEL-PROP-${PAGES[item.page]}-${U}`, content: `SENTINEL-PROP-body-${U}\n${String(n)}` },
					],
				});
				break;
			case "read":
				steps.push({ act: "tool", name: "notebook_read", callId: id, args: { name: `SENTINEL-PROP-${PAGES[item.page]}-${U}` } });
				break;
			case "index":
				steps.push({ act: "tool", name: "notebook_index", callId: id, args: {} });
				break;
			case "topic":
				steps.push({ act: "tool", name: "notebook_topic_set", callId: id, args: { topic: `SENTINEL-PROP-topic-${PAGES[item.page]}` } });
				break;
			case "requestHandoff":
				steps.push({ act: "command", name: "handoff", args: `SENTINEL-PROP-direction-${U}`, as: `command.${id}` });
				break;
			case "stageHandoff":
				turnCalls.push(id);
				steps.push(
					{ act: "assistantMessage", calls: [{ id, name: "handoff" }] },
					{
						act: "modelToolCall",
						name: "handoff",
						callId: id,
						args: item.withInstruction
							? { nextInstruction: `SENTINEL-PROP-instr-${U}`, context: `SENTINEL-PROP-ctx-${U}` }
							: { context: `SENTINEL-PROP-ctx-${U}` },
					},
				);
				break;
			case "handoffRound":
				// One model turn whose only call is a handoff, then its settlement: staged → terminal.
				steps.push(
					{ act: "assistantMessage", calls: [...turnCalls.map((callId) => ({ id: callId, name: "handoff" })), { id, name: "handoff" }] },
					{ act: "modelToolCall", name: "handoff", callId: id, args: item.withInstruction ? { nextInstruction: `SENTINEL-PROP-instr-${U}` } : {} },
					{ act: "endTurn", toolResults: [...turnCalls, id].map((callId) => ({ callId })), ...(item.drop === "none" ? {} : { drop: item.drop }) },
					{ act: "hostEvent", event: item.settleBy === "turnStart" ? "turn_start" : "agent_settled", payload: {}, as: `event.${id}` },
				);
				turnCalls = [];
				break;
			case "endTurn":
				steps.push({ act: "endTurn", toolResults: turnCalls.map((callId) => ({ callId })), ...(item.drop === "none" ? {} : { drop: item.drop }) });
				turnCalls = [];
				break;
			case "turnStart":
				steps.push({ act: "hostEvent", event: "turn_start", payload: {}, as: `event.${id}` });
				break;
			case "settle":
				steps.push({ act: "hostEvent", event: "agent_settled", payload: {}, as: `event.${id}` });
				break;
			case "contextHook":
				steps.push({ act: "contextHook", as: `ctx.${id}` });
				break;
			case "usage":
				steps.push({ act: "setContextUsage", usage: { tokens: item.percent * 2000, percent: item.percent, contextWindow: 200_000 } });
				break;
			case "spawn":
				steps.push(
					item.outcome === "success"
						? { act: "armChild", name: id, sessionId: `child-${id}`, messages: [{ text: `  SENTINEL-PROP-answer-${U}  ` }] }
						: item.outcome === "error"
							? { act: "armChild", name: id, sessionId: `child-${id}`, prompt: "reject", error: `SENTINEL-PROP-error-${U}` }
							: { act: "armChild", name: id, factory: "throw", error: `SENTINEL-PROP-create-${U}` },
					{ act: "tool", name: "spawn", callId: id, args: { prompt: `SENTINEL-PROP-prompt-${U}` } },
				);
				break;
			case "readonly":
				steps.push({ act: "command", name: "readonly", as: `command.${id}` });
				break;
			case "tree":
				turnCalls = [];
				steps.push({ act: "navigateTree", to: "root" });
				break;
			case "new":
				turnCalls = [];
				steps.push({ act: "newSession" });
				break;
			case "clock":
				steps.push({ act: "advanceClock", ms: item.ms });
				break;
		}
	}
	// A final index (state/event agreement), then a /new that closes every lifecycle still open.
	steps.push({ act: "tool", name: "notebook_index", callId: "final-index", args: {} }, { act: "newSession" });
	const resets = steps.filter((step) => step.act === "newSession").length;
	return {
		id: "PROP-TRACE-001",
		contract: "pi-events/v1",
		protocol: 1,
		title: "Generated schedule (fast-check, minimized)",
		requirements: ["HO-END-ONE-TERMINAL"],
		requires: ["deterministic-core", "deterministic-clock", "deterministic-ids", "branch-persistence", "in-process-evidence"],
		given: {
			sessionId: "s-prop-0",
			newSessionIds: Array.from({ length: resets }, (_, index) => `s-prop-${String(index + 1)}`),
			clock: { epochMs: 1_767_225_600_000, monotonicMs: 1000 },
			idPrefix: "req-",
			contextUsage: { tokens: 60_000, percent: 30, contextWindow: 200_000 },
		},
		steps,
		assert: {
			schema: true,
			terminals: "exactlyOne",
			forbidPayloadText: SENTINELS,
			observerIsolation: { deepFrozen: true, freshPayloads: true },
		},
	};
}

function isRecord(value: unknown): value is Record<string, Json> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Paths of numbers that are negative or not finite. */
function negativeNumbers(value: Json, path: string, out: string[]): void {
	if (typeof value === "number") {
		if (!Number.isFinite(value) || value < 0) {
			out.push(`${path} = ${String(value)}`);
		}
	} else if (Array.isArray(value)) {
		value.forEach((item, index) => {
			negativeNumbers(item, `${path}/${String(index)}`, out);
		});
	} else if (isRecord(value)) {
		for (const [key, item] of Object.entries(value)) {
			negativeNumbers(item, `${path}/${key}`, out);
		}
	}
}

/** The properties the contract states but the fixture grammar cannot express, checked on the raw trace. */
function agreementFailures(fixture: Fixture, { trace }: ModeTrace): string[] {
	const failures: string[] = [];
	const events = trace.events.map(({ channel, payload }) => ({ channel, payload: isRecord(payload) ? payload : {} }));
	const where = (channel: string, field?: string, value?: Json) =>
		events.filter((event) => event.channel === channel && (field === undefined || event.payload[field] === value));
	const outcomes = (prefix: string, okOnly: boolean) =>
		fixture.steps.flatMap((step) => {
			const callId = typeof step.callId === "string" ? step.callId : null;
			const ids = step.act === "notebookWrites" && Array.isArray(step.writes) ? step.writes.map((write) => (isRecord(write) ? write.callId : null)) : [callId];
			return ids
				.filter((id): id is string => typeof id === "string" && id.startsWith(prefix))
				.filter((id) => {
					const outcome = trace.observations[`tool.${id}`];
					return !okOnly || (isRecord(outcome) && outcome.ok === true);
				});
		});
	const expectCount = (label: string, actual: number, expected: number) => {
		if (actual !== expected) {
			failures.push(`${label}: ${String(actual)} events for ${String(expected)} operations`);
		}
	};
	for (const [index, event] of events.entries()) {
		negativeNumbers(event.payload, `event ${String(index + 1)} ${event.channel}`, failures);
	}
	expectCount("stored writes vs successful notebook_write calls", where("schematic:notebook", "outcome", "stored").length, outcomes("write-", true).length);
	expectCount(
		"write facts vs notebook_write calls (no append fault is generated)",
		where("schematic:notebook", "op", "write").length,
		outcomes("write-", false).length,
	);
	expectCount("read facts vs successful notebook_read calls", where("schematic:notebook", "op", "read").length, outcomes("read-", true).length);
	expectCount(
		"index facts vs successful notebook_index calls",
		where("schematic:notebook", "op", "index").length,
		[...outcomes("index-", true), ...outcomes("final-index", true)].length,
	);
	expectCount("spawn_end vs spawn invocations", where("schematic:spawn_end").length, outcomes("spawn-", false).length);
	expectCount("spawn_attempt_start vs spawns that returned a result", where("schematic:spawn_attempt_start").length, outcomes("spawn-", true).length);
	const staged = fixture.steps
		.filter((step) => step.act === "modelToolCall")
		.filter((step) => {
			const outcome = typeof step.callId === "string" ? trace.observations[`tool.${step.callId}`] : undefined;
			return isRecord(outcome) && outcome.ok === true && isRecord(outcome.value) && outcome.value.blocked !== true && outcome.value.terminate === true;
		});
	expectCount("staged facts vs handoff calls that staged", where("schematic:handoff", "phase", "staged").length, staged.length);
	expectCount(
		"readonly command facts vs /readonly commands",
		where("schematic:readonly", "source", "command").length,
		fixture.steps.filter((step) => step.act === "command" && step.name === "readonly").length,
	);
	// The final index fact reports the page count the final index returned.
	const finalIndex = trace.observations["tool.final-index"];
	const lastIndexFact = where("schematic:notebook", "op", "index").at(-1);
	const entries = isRecord(finalIndex) && isRecord(finalIndex.value) && isRecord(finalIndex.value.details) ? finalIndex.value.details.entries : undefined;
	if (!Array.isArray(entries) || lastIndexFact?.payload.pageCount !== entries.length) {
		failures.push(`final index fact pageCount ${JSON.stringify(lastIndexFact?.payload.pageCount)} != returned entries ${JSON.stringify(entries)}`);
	}
	// The last readonly fact's posture is the final readonly status (no fact: readonly never changed from off).
	const statuses = trace.observations["host.statuses"];
	const readonlyShown = isRecord(statuses) && typeof statuses["pi-schematic-readonly"] === "string";
	const lastReadonly = where("schematic:readonly").at(-1);
	if ((lastReadonly?.payload.enabled ?? false) !== readonlyShown) {
		failures.push(
			`last readonly fact enabled=${JSON.stringify(lastReadonly?.payload.enabled)} but the readonly status is ${readonlyShown ? "shown" : "cleared"}`,
		);
	}
	return failures;
}

/** Persist a shrunk failing schedule as a portable fixture and return its path. */
function persistFailure(fixture: Fixture, failures: string[]): string {
	const dir = process.env.PI_EVENTS_PROP_FAILURE_DIR ?? join(tmpdir(), "pi-events-prop-failures");
	mkdirSync(dir, { recursive: true });
	const path = join(dir, `prop-trace-seed-${String(SEED)}.json`);
	const persisted = { $comment: `Minimized failing schedule (seed ${String(SEED)}): ${failures.join("; ")}`, ...fixture };
	writeFileSync(path, `${JSON.stringify(persisted, null, 2)}\n`);
	return path;
}

/** Event kinds the default schedules (seed 119, 100 runs) must exercise. */
const EXPECTED_KINDS = [
	"schematic:handoff:abandoned",
	"schematic:handoff:completed",
	"schematic:handoff:failed",
	"schematic:handoff:refused",
	"schematic:handoff:rejected",
	"schematic:handoff:staged",
	"schematic:handoff_request:cleared",
	"schematic:handoff_request:fulfilled",
	"schematic:handoff_request:requested",
	"schematic:notebook:write",
	"schematic:readonly:command",
	"schematic:spawn_attempt_start",
	"schematic:spawn_end:error",
	"schematic:spawn_end:rejected",
	"schematic:spawn_end:success",
	"schematic:watchdog:requested_handoff",
];

/** What the generated schedules exercised (non-vacuity). */
const stats = { kinds: new Set<string>() };

async function schedulePasses(actions: Action[]): Promise<{ fixture: Fixture; failures: string[] }> {
	const fixture = toFixture(actions);
	const result = await runFixture(fixture, createPiDeterministicAdapter);
	if (result.status === "unsupported") {
		return { fixture, failures: [`unsupported: ${result.missing.join(", ")}`] };
	}
	const failures = result.status === "failed" ? [...result.failures] : [];
	for (const { trace } of result.traces) {
		for (const { channel, payload } of trace.events) {
			const record = isRecord(payload) ? payload : {};
			const value = ["phase", "action", "op", "outcome", "kind", "change", "decision", "source"]
				.map((name) => record[name])
				.find((item) => typeof item === "string");
			stats.kinds.add(typeof value === "string" ? `${channel}:${value}` : channel);
		}
	}
	for (const trace of result.traces) {
		failures.push(...agreementFailures(fixture, trace));
	}
	return { fixture, failures };
}

test("generated schedules keep lifecycle uniqueness, state/event agreement, nonnegative metrics and privacy", async () => {
	let shrunk: { fixture: Fixture; failures: string[] } | undefined;
	const outcome = await fc.check(
		fc.asyncProperty(fc.array(action, { minLength: 1, maxLength: 40 }), async (actions) => {
			const checked = await schedulePasses(actions);
			if (checked.failures.length > 0) {
				// fast-check reports the last failing (most shrunk) case; keep its fixture.
				shrunk = checked;
				return false;
			}
			return true;
		}),
		{ seed: SEED, numRuns: RUNS },
	);
	const failure = outcome.failed && shrunk !== undefined ? `${persistFailure(shrunk.fixture, shrunk.failures)}: ${shrunk.failures.join("\n")}` : null;
	expect(failure, "minimized failing schedule (persisted as a fixture)").toBeNull();
	expect(outcome.numRuns, "every generated schedule ran").toBe(RUNS);
	// Non-vacuity: the default schedules reach every lifecycle's starts and terminals (another seed or
	// run count may not, so only the exact default configuration requires it).
	const expected = SEED === 119 && RUNS === 100 ? EXPECTED_KINDS : [];
	expect([...stats.kinds]).toStrictEqual(expect.arrayContaining(expected));
});

test("the property check itself fails, and persists a fixture, for a schedule that breaks a property", async () => {
	// Negative control: a schedule whose trace is checked against a deliberately wrong expectation
	// (one write fact too many) must fail the agreement check, so a passing property is not vacuous.
	const fixture = toFixture([{ kind: "write", page: 0, big: false }]);
	const result = await runFixture(fixture, createPiDeterministicAdapter);
	expect(result.status).toBe("passed");
	const [baseline] = result.status === "passed" ? result.traces : [];
	const tampered: ModeTrace = {
		...baseline,
		trace: {
			...baseline.trace,
			events: [...baseline.trace.events, ...baseline.trace.events.filter((event) => isRecord(event.payload) && event.payload.op === "write")],
		},
	};
	expect(agreementFailures(fixture, tampered).join("\n")).toMatch(/stored writes vs successful notebook_write calls: 2 events for 1 operations/);
	const negative: ModeTrace = {
		...baseline,
		trace: {
			...baseline.trace,
			events: baseline.trace.events.map((event) =>
				isRecord(event.payload) && event.payload.op === "write" ? { ...event, payload: { ...event.payload, inputBytes: -1 } } : event,
			),
		},
	};
	expect(agreementFailures(fixture, negative).join("\n")).toMatch(/inputBytes = -1/);
	const dir = join(tmpdir(), `pi-events-prop-control-${String(process.pid)}`);
	process.env.PI_EVENTS_PROP_FAILURE_DIR = dir;
	try {
		expect(persistFailure(fixture, ["control"])).toBe(join(dir, `prop-trace-seed-${String(SEED)}.json`));
	} finally {
		delete process.env.PI_EVENTS_PROP_FAILURE_DIR;
	}
});
