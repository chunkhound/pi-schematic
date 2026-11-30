// Oracle quality (MUT-ORACLE in contracts/pi-events/v1/coverage.json): each deliberate defect it
// lists is applied to a real implementation trace of a corpus fixture (recorded by the
// deterministic adapter), and that fixture's own hand-authored assertions must then fail. The
// defects are applied to the observed trace only, so the controls fail independently of adapter
// internals; the canned-trace controls in public-events.test.ts cover the oracle's individual rules.
//
// Defects: duplicate terminal, missing terminal, early completion, wrong parent session, wrong
// spawn ID, shallow-only freeze, content leak, awaited observer, wrong UTF-8 byte count, missing
// rejection event.

import { describe, expect, test } from "vitest";
import { evaluateFixture, type ModeTrace } from "../conformance/oracle.js";
import { createPiDeterministicAdapter } from "../conformance/pi-adapter.js";
import type { EmissionEvidence, EventRecord, Fixture, Json } from "../conformance/protocol.js";
import { loadFixtures, runFixture } from "../conformance/runner.js";

/** A corpus fixture, as the runner loads and grammar-checks it. */
function loadFixture(file: string): Fixture {
	const loaded = loadFixtures().find((item) => item.file === `fixtures/${file}`);
	if (loaded === undefined) {
		throw new Error(`No corpus fixture ${file}`);
	}
	return loaded.fixture;
}

function isRecord(value: unknown): value is Record<string, Json> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The fixture's real traces, all observer modes, as the deterministic adapter recorded them. */
async function realTraces(fixture: Fixture): Promise<ModeTrace[]> {
	const result = await runFixture(fixture, createPiDeterministicAdapter);
	if (result.status !== "passed") {
		throw new Error(`${fixture.id} must pass before it can serve as a mutation baseline: ${JSON.stringify(result)}`);
	}
	return result.traces;
}

type Mutation = (trace: ModeTrace) => ModeTrace;

const where = (predicate: (event: EventRecord, payload: Record<string, Json>) => boolean) => (event: EventRecord) =>
	isRecord(event.payload) && predicate(event, event.payload);

/** Apply `edit` to the events of every mode. */
function editEvents(edit: (events: EventRecord[]) => EventRecord[]): Mutation {
	return ({ mode, trace }) => ({ mode, trace: { ...trace, events: edit(trace.events).map((event, index) => ({ ...event, seq: index + 1 })) } });
}

function editPayload(
	select: (event: EventRecord, payload: Record<string, Json>) => boolean,
	change: (payload: Record<string, Json>) => Record<string, Json>,
): Mutation {
	return editEvents((events) =>
		events.map((event) => (where(select)(event) && isRecord(event.payload) ? { ...event, payload: change(event.payload) } : event)),
	);
}

function editEvidence(change: (item: EmissionEvidence) => EmissionEvidence, modeName?: string): Mutation {
	return ({ mode, trace }) => ({
		mode,
		trace: { ...trace, evidence: modeName !== undefined && mode.name !== modeName ? trace.evidence : trace.evidence?.map(change) },
	});
}

const isPhase = (phase: string) => (event: EventRecord, payload: Record<string, Json>) => event.channel === "schematic:handoff" && payload.phase === phase;

const DEFECTS: { defect: string; fixture: string; mutate: Mutation; failure: RegExp }[] = [
	{
		defect: "duplicate terminal",
		fixture: "handoff/ho-end-001.json",
		mutate: editEvents((events) => [...events, ...events.filter(where(isPhase("completed")))]),
		failure: /2 terminal events|expected exactly/,
	},
	{
		defect: "missing terminal",
		fixture: "handoff/ho-end-001.json",
		mutate: editEvents((events) => events.filter((event) => !where(isPhase("completed"))(event))),
		failure: /no terminal event/,
	},
	{
		defect: "early completion (terminal before the persisted cut is resolved)",
		fixture: "handoff/ho-end-001.json",
		mutate: editEvents((events) => {
			const completed = events.filter(where(isPhase("completed")));
			const rest = events.filter((event) => !where(isPhase("completed"))(event));
			const staged = rest.findIndex(where(isPhase("staged")));
			return [...rest.slice(0, staged + 1), ...completed, ...rest.slice(staged + 1)];
		}),
		failure: /trace\[\d+\]/,
	},
	{
		defect: "wrong parent session on a child-origin fact",
		fixture: "notebook/nb-child-001.json",
		mutate: editPayload(
			(_event, payload) => payload.origin === "child",
			(payload) => ({ ...payload, sessionId: "child-tool-session" }),
		),
		failure: /sessionId|trace\[\d+\]|leaks/,
	},
	{
		defect: "wrong spawn ID on a child-origin fact",
		fixture: "notebook/nb-child-001.json",
		mutate: editPayload(
			(_event, payload) => payload.origin === "child",
			(payload) => ({ ...payload, spawnId: "sp-other" }),
		),
		failure: /spawnId|trace\[\d+\]/,
	},
	{
		defect: "wrong spawn ID on the invocation terminal",
		fixture: "spawn/sp-start-001.json",
		mutate: editPayload(
			(event) => event.channel === "schematic:spawn_end",
			(payload) => ({ ...payload, spawnId: "sp-other" }),
		),
		failure: /spawnId|no terminal event|trace\[\d+\]/,
	},
	{
		defect: "shallow-only freeze",
		fixture: "spawn/sp-obs-001.json",
		mutate: editEvidence((item) => ({ ...item, unfrozenPaths: ["/route"] })),
		failure: /not deeply frozen at \/route/,
	},
	{
		defect: "content leak",
		fixture: "spawn/sp-start-001.json",
		mutate: editPayload(
			(event) => event.channel === "schematic:spawn_end",
			(payload) => ({ ...payload, route: { status: "inherited", note: "SENTINEL-ANSWER" } }),
		),
		failure: /leaks sentinel "SENTINEL"/,
	},
	{
		defect: "awaited observer (an async-gated listener settled before its step returned)",
		fixture: "spawn/sp-obs-001.json",
		mutate: editEvidence((item) => ({ ...item, gatedPendingAtStepEnd: 0 }), "async-gated"),
		failure: /async-gated observer settled before its step returned/,
	},
	{
		defect: "wrong UTF-8 byte count (UTF-16 code units)",
		fixture: "handoff/ho-stage-001.json",
		mutate: editPayload(isPhase("staged"), (payload) => ({ ...payload, instructionBytes: "SENTINEL-INSTR héllo ✓".length })),
		failure: /instructionBytes|trace\[\d+\]/,
	},
	{
		defect: "missing rejection event",
		fixture: "handoff/ho-rej-001.json",
		mutate: editEvents((events) => events.filter((event) => !where(isPhase("rejected"))(event))),
		failure: /trace|expected exactly/,
	},
	{
		defect: "missing size-rejection event (notebook)",
		fixture: "notebook/nb-write-003.json",
		mutate: editEvents((events) => events.filter((event) => !(isRecord(event.payload) && event.payload.outcome === "rejected"))),
		failure: /trace|expected exactly/,
	},
];

describe("mutation controls on real traces", () => {
	test.for(DEFECTS.map((item) => [item.defect, item] as const))("the corpus rejects: %s", async ([, { fixture: file, mutate, failure }]) => {
		const fixture = loadFixture(file);
		const traces = await realTraces(fixture);
		expect(evaluateFixture(fixture, traces), `${fixture.id} passes unmutated`).toStrictEqual([]);
		const failures = evaluateFixture(fixture, traces.map(mutate));
		expect(failures.join("\n"), `${fixture.id} must fail for this defect`).toMatch(failure);
	});
});
