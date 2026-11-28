// Runs the portable pi-events/v1 conformance corpus (contracts/pi-events/v1/fixtures/**) against
// the deterministic pi adapter, proves the oracle rejects malformed traces (negative controls),
// and unit-tests the emission boundary in events.ts.
//
// Fixture expectations are hand-authored in the JSON files; nothing here derives an expected
// payload from production code.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { TuiMainScreen } from "@earendil-works/pi-tui";
import { createModelGroupsComponent } from "../../model-groups/tui.js";
import { createModelRegistry, stubInstance, theme } from "./helpers.js";
import { group } from "./model-groups-helpers.js";
import { assertPresent, isRecord } from "../assertions.js";
import {
	__setPublicEventHooksForTests,
	bindPublicEvents,
	captureLifecycleContext,
	elapsedMs,
	emitPublic,
	eventSessionId,
	freezeCopy,
	newPublicEventId,
	utf8Bytes,
} from "../../events.js";
import { createRecordingBus } from "../conformance/bus.js";
import { createPiDeterministicAdapter } from "../conformance/pi-adapter.js";
import { CONTRACT_DIR, evaluateFixture, evaluateTrace, loadContract, type ModeTrace } from "../conformance/oracle.js";
import type { Assertions, EmissionEvidence, EventRecord, Fixture, Json, ObserverMode, Trace } from "../conformance/protocol.js";
import { REAL_HOST_ACTIONS } from "../conformance/real-host-actions.js";
import { loadFixtures, missingCapabilities, runFixture } from "../conformance/runner.js";

const fixtures = loadFixtures();

/** A capability the deterministic lane does not provide but another lane or machine does. */
function isOtherLaneCapability(missing: string): boolean {
	return missing === "real-host" || missing.startsWith("os-sandbox-");
}

// Fixtures this lane cannot run (they need the real host or another machine's OS sandbox) are
// partitioned before the tests, by the adapter's declared capabilities, so each is an explicit,
// named exclusion rather than a skipped or conditional test. Actions never exclude: a supported
// fixture using an action this adapter lacks fails (runner.ts).
const deterministicLane = createPiDeterministicAdapter();
const unsupportedBy = (fixture: Fixture): string[] => missingCapabilities(fixture, deterministicLane);
const supported = fixtures.filter(({ fixture }) => unsupportedBy(fixture).length === 0);
const excluded = fixtures.filter(({ fixture }) => unsupportedBy(fixture).length > 0);

/** coverage.json's requirement → fixture map. */
function coverageFixtures(): Map<string, string[]> {
	const coverage: unknown = JSON.parse(readFileSync(join(CONTRACT_DIR, loadContract().manifest.coverage), "utf8"));
	const requirements = isRecord(coverage) && Array.isArray(coverage.requirements) ? (coverage.requirements as unknown[]) : [];
	return new Map(
		requirements.map((requirement) => {
			if (!isRecord(requirement) || typeof requirement.id !== "string" || !Array.isArray(requirement.fixtures)) {
				throw new Error(`malformed coverage.json requirement ${JSON.stringify(requirement)}`);
			}
			return [requirement.id, requirement.fixtures.filter((id): id is string => typeof id === "string")];
		}),
	);
}

describe("conformance corpus", () => {
	test("every fixture ID is unique and every fixture is listed in coverage.json", () => {
		const ids = fixtures.map(({ fixture }) => fixture.id);
		expect(new Set(ids).size, "fixture IDs must be unique").toBe(ids.length);
		const listed = new Set([...coverageFixtures().values()].flat());
		expect(
			ids.filter((id) => !listed.has(id)),
			"fixtures missing from coverage.json",
		).toStrictEqual([]);
	});

	test("coverage.json requirement → fixtures and each fixture's requirements are exact inverses", () => {
		const fromCoverage = [...coverageFixtures()].flatMap(([requirement, ids]) => ids.map((id) => `${requirement} ← ${id}`));
		const fromFixtures = fixtures.flatMap(({ fixture }) => fixture.requirements.map((requirement) => `${requirement} ← ${fixture.id}`));
		expect(
			fromCoverage.filter((pair) => !fromFixtures.includes(pair)),
			"coverage.json lists a fixture whose requirements omit the requirement",
		).toStrictEqual([]);
		expect(
			fromFixtures.filter((pair) => !fromCoverage.includes(pair)),
			"a fixture claims a requirement whose coverage.json row omits it",
		).toStrictEqual([]);
	});

	test("every fixture action is declared by an adapter of a lane that can run the fixture", () => {
		const undeclared = fixtures.flatMap(({ fixture }) =>
			fixture.steps
				.map((step) => step.act)
				.filter((act) => {
					// A missing OS sandbox backend is a property of this machine, not of the lane: another
					// machine runs the fixture on this same adapter, so its actions must still be declared here.
					const laneCanRun = unsupportedBy(fixture).every((missing) => missing.startsWith("os-sandbox-"));
					const deterministic = laneCanRun && deterministicLane.actions.includes(act);
					const realHost = (fixture.requires.length === 0 || fixture.requires.includes("real-host")) && (REAL_HOST_ACTIONS as readonly string[]).includes(act);
					return !deterministic && !realHost;
				})
				.map((act) => `${fixture.id}: ${act}`),
		);
		expect(undeclared).toStrictEqual([]);
	});

	test("an action the adapter lacks fails a fixture whose capabilities it has, instead of excluding it", async () => {
		const unknownAction: Fixture = {
			id: "NEG-ACTION-001",
			contract: "pi-events/v1",
			protocol: 1,
			title: "an action no adapter declares",
			requirements: [],
			requires: ["deterministic-core"],
			steps: [{ act: "noSuchAction" }],
			assert: {},
		};
		expect(await runFixture(unknownAction, createPiDeterministicAdapter)).toStrictEqual({
			status: "failed",
			failures: ["the adapter has every required capability but no action noSuchAction"],
			traces: [],
		});
		expect(await runFixture({ ...unknownAction, requires: ["real-host"] }, createPiDeterministicAdapter)).toStrictEqual({
			status: "unsupported",
			missing: ["real-host"],
		});
	});

	test.for(supported.map((loaded) => [loaded.file, loaded] as const))("%s", async ([, { fixture }]) => {
		const result = await runFixture(fixture, createPiDeterministicAdapter);
		expect(result.status === "failed" ? result.failures : [], `${fixture.id} failures`).toStrictEqual([]);
		expect(result.status, fixture.id).toBe("passed");
	});

	// An excluded fixture must be unsupported here only for a capability another lane or machine
	// provides (the real host, an OS sandbox this machine lacks); `npm run test:conformance` reports each.
	test.for(excluded.map((loaded) => [loaded.file, loaded] as const))("%s (excluded on this lane)", async ([, { fixture }]) => {
		const result = await runFixture(fixture, createPiDeterministicAdapter);
		expect(result.status, fixture.id).toBe("unsupported");
		expect(result.status === "unsupported" ? result.missing.filter((missing) => !isOtherLaneCapability(missing)) : [], fixture.id).toStrictEqual([]);
	});
});

test("Model Groups change observers see completed navigation and render, not an intermediate delete screen", () => {
	let groups = [group("review", { scope: "project" })];
	const order: string[] = [];
	const component = createModelGroupsComponent(
		stubInstance(TuiMainScreen.prototype, { requestRender: () => order.push("render") }),
		theme,
		createModelRegistry({}),
		{ cwd: "/tmp/project", policy: "global-project" },
		() => undefined,
		{
			initialValidation: { groups, loadIssues: [] },
			store: {
				deleteGroup: () => {
					order.push("delete");
					groups = [];
					return { otherScopeHasOverride: false };
				},
				listResolvedModelGroups: () => {
					order.push("refresh");
					return { groups, loadIssues: [] };
				},
			},
			onChanged: (change, snapshot) => {
				order.push("event");
				expect(change).toStrictEqual({ change: "deleted", scope: "project" });
				expect(snapshot).toStrictEqual([]);
				expect(component.render(100).join("\n")).not.toContain("Delete Model Group");
			},
		},
	);
	component.handleInput?.("D");
	component.handleInput?.("\u001b[B");
	order.length = 0;
	component.handleInput?.("\r");
	expect(order).toStrictEqual(["delete", "refresh", "render", "event"]);
});

// ── Negative controls: canned traces only exercise the oracle, never the implementation ──

const BASE = { v: 1, ts: 1_767_225_600_000, sessionId: "session-neg" };

const STAGED: Record<string, Json> = {
	...BASE,
	phase: "staged",
	toolCallId: "call-1",
	handoffId: "handoff-1",
	trigger: "model",
	instructionSource: "model",
	readonly: false,
	contextTokens: 40_000,
	contextPercent: 20,
	instructionBytes: 5,
	contextBytes: 0,
	discardRequested: 0,
	notebookPages: 1,
	topicSet: false,
};

const COMPLETED: Record<string, Json> = {
	...BASE,
	phase: "completed",
	toolCallId: "call-1",
	handoffId: "handoff-1",
	trigger: "model",
	instructionSource: "model",
	readonly: false,
	successorRan: true,
	pagesKept: 1,
	pagesDiscarded: 0,
	discardNotPersisted: 0,
	durationMs: 12.5,
};

const STORED: Record<string, Json> = {
	...BASE,
	op: "write",
	origin: "parent",
	spawnId: null,
	inputBytes: 4,
	outcome: "stored",
	overwrite: false,
	storedBytes: 4,
	storedLines: 1,
	clipped: false,
	pageCount: 1,
	epoch: 1,
};

function trace(...events: [string, Json][]): Trace {
	return { events: events.map(([channel, payload], index): EventRecord => ({ seq: index + 1, channel, payload })), observations: {} };
}

function withField(payload: Record<string, Json>, field: string, value: Json | undefined): Json {
	const copy = { ...payload };
	if (value === undefined) {
		Reflect.deleteProperty(copy, field);
	} else {
		copy[field] = value;
	}
	return copy;
}

const HANDOFF_ORDER: Assertions = {
	trace: [
		{ channel: "schematic:handoff", payload: { $partial: { phase: "staged", handoffId: { $var: "H" } } } },
		{ channel: "schematic:handoff", payload: { $partial: { phase: "completed", handoffId: { $var: "H" } } } },
	],
	noUnexpectedEvents: true,
	terminals: "exactlyOne",
};

describe("oracle negative controls", () => {
	test("the well-formed canned trace passes, so each control below fails for its one defect", () => {
		expect(evaluateTrace(HANDOFF_ORDER, trace(["schematic:handoff", STAGED], ["schematic:handoff", COMPLETED]))).toStrictEqual([]);
	});

	test.each<[string, Trace, Assertions, RegExp]>([
		["an extra field", trace(["schematic:notebook", withField(STORED, "pageHash", "abc")]), {}, /violates its schema/],
		["a missing required field", trace(["schematic:notebook", withField(STORED, "storedLines", undefined)]), {}, /violates its schema/],
		["a wrong enum value", trace(["schematic:notebook", withField(STORED, "outcome", "saved")]), {}, /violates its schema/],
		["a fractional ts", trace(["schematic:notebook", withField(STORED, "ts", 1.5)]), {}, /violates its schema/],
		["a conditional field on the wrong phase", trace(["schematic:handoff", withField(STAGED, "durationMs", 3)]), {}, /violates its schema/],
		[
			"a human instruction without a requested trigger",
			trace(["schematic:handoff", withField(STAGED, "instructionSource", "human")]),
			{},
			/violates its schema/,
		],
		["a requested trigger without enforcementAttempts", trace(["schematic:handoff", withField(STAGED, "trigger", "requested")]), {}, /violates its schema/],
		["enforcementAttempts without a pending request", trace(["schematic:handoff", withField(STAGED, "enforcementAttempts", 0)]), {}, /violates its schema/],
		["an unknown channel", trace(["schematic:unknown", { ...BASE }]), {}, /not in the contract/],
		[
			"a duplicate terminal",
			trace(["schematic:handoff", STAGED], ["schematic:handoff", COMPLETED], ["schematic:handoff", COMPLETED]),
			{ terminals: "exactlyOne" },
			/2 terminal events/,
		],
		["a missing terminal", trace(["schematic:handoff", STAGED]), { terminals: "exactlyOne" }, /no terminal event/],
		[
			"a content leak in a value",
			trace(["schematic:notebook", withField(STORED, "spawnId", null)], ["schematic:handoff", withField(STAGED, "toolCallId", "x-LEAK-x")]),
			{ forbidPayloadText: ["LEAK"] },
			/leaks sentinel "LEAK" at \/toolCallId/,
		],
		[
			"a content leak in a key",
			trace(["schematic:notebook", { ...STORED, "page-LEAK": 1 }]),
			{ schema: false, forbidPayloadText: ["LEAK"] },
			/leaks sentinel "LEAK" at \/page-LEAK \(key\)/,
		],
		[
			"a content leak in a nested array",
			trace(["schematic:frontmatter", { ...BASE, kind: "skill", outcome: "blocked_streaming", fields: ["model", "LEAK"] }]),
			{ schema: false, forbidPayloadText: ["LEAK"] },
			/leaks sentinel "LEAK" at \/fields\/1/,
		],
		["the wrong order", trace(["schematic:handoff", COMPLETED], ["schematic:handoff", STAGED]), HANDOFF_ORDER, /trace\[0\]/],
		[
			"a wrong join",
			trace(["schematic:handoff", STAGED], ["schematic:handoff", withField(COMPLETED, "handoffId", "handoff-2")]),
			HANDOFF_ORDER,
			/\$H is "handoff-1"/,
		],
		[
			"an unexpected event",
			trace(["schematic:handoff", STAGED], ["schematic:handoff", COMPLETED], ["schematic:notebook", STORED]),
			HANDOFF_ORDER,
			/expected exactly 2/,
		],
		["an event that must be absent", trace(["schematic:notebook", STORED]), { absent: ["event(schematic:notebook,write)"] }, /must be absent/],
		["a wrong count", trace(["schematic:notebook", STORED]), { count: [{ select: "event(schematic:notebook,write)", n: 2 }] }, /occurs 1 times/],
		[
			"an order violation",
			trace(["schematic:handoff", COMPLETED], ["schematic:notebook", STORED]),
			{ order: [["event(schematic:notebook,write)", "event(schematic:handoff,completed)"]] },
			/order .* violated/,
		],
		[
			"an unequal join",
			trace(["schematic:handoff", STAGED], ["schematic:handoff", withField(COMPLETED, "handoffId", "other")]),
			{ bind: { H: "event(schematic:handoff,staged).handoffId" }, equal: [["event(schematic:handoff,completed).handoffId", { $var: "H" }]] },
			/!= "handoff-1"|"other" != "handoff-1"/,
		],
		[
			"a common field mismatch",
			trace(["schematic:notebook", withField(STORED, "sessionId", "session-other")]),
			{ allEvents: { $partial: { sessionId: "session-neg" } } },
			/fails allEvents/,
		],
	])("rejects %s", (_name, observed, assertions, failure) => {
		const failures = evaluateTrace(assertions, observed);
		expect(failures.join("\n")).toMatch(failure);
	});

	const fixture: Fixture = {
		id: "NEG-ISOLATION-001",
		contract: "pi-events/v1",
		protocol: 1,
		title: "negative control",
		requirements: ["MUT-ORACLE"],
		requires: [],
		steps: [{ act: "noop" }],
		assert: { schema: false, observerIsolation: { deepFrozen: true, freshPayloads: true, mutationsRejected: true, sameObservations: true } },
	};
	const evidence = (overrides: Partial<EmissionEvidence>): EmissionEvidence => ({
		seq: 1,
		identity: 1,
		unfrozenPaths: [],
		listenerViews: {},
		mutations: [],
		retainedAtEnd: {},
		gatedPendingAtStepEnd: 0,
		gatedInvoked: 0,
		...overrides,
	});
	const baseline = { mode: { name: "baseline", observers: [] }, trace: { events: [], observations: { result: "same" }, evidence: [] } };

	test.each<[string, Partial<Trace>, RegExp]>([
		["a shallow freeze", { evidence: [evidence({ unfrozenPaths: ["/route"] })] }, /not deeply frozen at \/route/],
		["a reused payload object", { evidence: [evidence({ seq: 1, identity: 7 }), evidence({ seq: 2, identity: 7 })] }, /reuses an emitted payload/],
		["an accepted mutation", { evidence: [evidence({ mutations: [{ observer: 0, path: "", accepted: true }] })] }, /observer 0 changed/],
		["an observable behavior change", { observations: { result: "changed" }, evidence: [] }, /observation result differs/],
	])("rejects %s", (_name, observed, failure) => {
		const failures = evaluateFixture(fixture, [
			baseline,
			{ mode: { name: "mutator", observers: [{ behavior: "mutator" }] }, trace: { events: [], observations: { result: "same" }, ...observed } },
		]);
		expect(failures.join("\n")).toMatch(failure);
	});
});

// ── The emission boundary ─────────────────────────────────────────────

describe("emitPublic", () => {
	function capture(): { owner: object; emitted: [string, unknown][] } {
		const owner = {};
		const emitted: [string, unknown][] = [];
		bindPublicEvents(owner, {
			emit: (channel, data) => {
				emitted.push([channel, data]);
			},
		});
		return { owner, emitted };
	}

	const READ = { sessionId: "s", op: "read", origin: "parent", spawnId: null, found: true, bytes: 3, readClipped: false, pageCount: 1, epoch: 1 } as const;

	test("adds v and ts, copies the payload and freezes it recursively", () => {
		__setPublicEventHooksForTests({ epochNow: () => 42 });
		try {
			const { owner, emitted } = capture();
			const route = { status: "routed", group: "g", provider: "p", modelId: "m" } as const;
			const constraintKeys: "modalities"[] = ["modalities"];
			const input = {
				sessionId: "s",
				spawnId: "call",
				attempt: 1,
				childSessionId: null,
				route,
				thinkingRequested: "high",
				thinkingEffective: "high",
				constraintKeys,
				promptBytes: 1,
				toolCount: 1,
				notebookPages: 0,
				readonly: false,
				liveChildren: 1,
			} as const;
			emitPublic(owner, "schematic:spawn_attempt_start", input);
			const [[channel, payload]] = emitted;
			expect(channel).toBe("schematic:spawn_attempt_start");
			expect(payload).toStrictEqual({ v: 1, ts: 42, ...input });
			expect(payload, "a fresh object, not the input").not.toBe(input);
			const record = isRecord(payload) ? payload : undefined;
			assertPresent(record, "an object payload");
			expect([Object.isFrozen(record), Object.isFrozen(record.route), Object.isFrozen(record.constraintKeys)]).toStrictEqual([true, true, true]);
			expect([Object.isFrozen(route), Object.isFrozen(constraintKeys)], "the caller's values stay mutable").toStrictEqual([false, false]);
		} finally {
			__setPublicEventHooksForTests(null);
		}
	});

	test("emits a fresh payload per call", () => {
		const { owner, emitted } = capture();
		emitPublic(owner, "schematic:notebook", READ);
		emitPublic(owner, "schematic:notebook", READ);
		expect(emitted[0][1]).not.toBe(emitted[1][1]);
	});

	test("never throws: a throwing transport, a stale runtime and an unbound owner are all swallowed", () => {
		const throwing = {};
		bindPublicEvents(throwing, {
			emit: () => {
				throw new Error("stale runtime");
			},
		});
		expect(() => {
			emitPublic(throwing, "schematic:notebook", READ);
			emitPublic({}, "schematic:notebook", READ);
		}).not.toThrow();
	});

	test("does not await listeners: emission returns before an async listener settles", () => {
		let settled = false;
		const owner = {};
		bindPublicEvents(owner, {
			emit: () => {
				void Promise.resolve().then(() => {
					settled = true;
				});
			},
		});
		emitPublic(owner, "schematic:notebook", READ);
		expect(settled, "the listener's continuation has not run when emitPublic returns").toBe(false);
	});

	test("freezeCopy omits object members without a JSON value and breaks cycles", () => {
		const cyclic: Record<string, unknown> = { a: 1, f: () => 1, u: undefined, list: [1, { u: undefined }] };
		cyclic.self = cyclic;
		expect(freezeCopy(cyclic)).toStrictEqual({ a: 1, list: [1, {}] });
	});

	test("an array item without a JSON value is never encoded as null: the payload is not emitted", () => {
		for (const item of [undefined, () => 1, Symbol("s"), 1n]) {
			expect(() => freezeCopy({ list: [1, item] }), String(item)).toThrow(/array item 1 has no JSON representation/);
		}
		const cyclic: unknown[] = [1];
		cyclic.push(cyclic);
		expect(() => freezeCopy({ cyclic })).toThrow(/array item 1/);
		const owner = {};
		const emitted: unknown[] = [];
		bindPublicEvents(owner, { emit: (_channel, data) => emitted.push(data) });
		// A malformed payload a cast smuggled past the types: emission swallows it and sends nothing.
		const malformed: Record<string, unknown> = { ...READ };
		Reflect.set(malformed, "fields", ["model", undefined]);
		expect(() => {
			Reflect.apply(emitPublic, undefined, [owner, "schematic:notebook", malformed]);
		}).not.toThrow();
		expect(emitted).toStrictEqual([]);
	});

	test("lifecycle context captures the session at once and measures monotonic elapsed time", () => {
		let now = 100;
		__setPublicEventHooksForTests({ monotonicNow: () => now });
		try {
			let id = "session-old";
			const lifecycle = captureLifecycleContext({ sessionManager: { getSessionId: () => id } });
			id = "session-new";
			now = 112.5;
			expect([lifecycle.sessionId, elapsedMs(lifecycle), Object.isFrozen(lifecycle)]).toStrictEqual(["session-old", 12.5, true]);
			now = 50;
			expect(elapsedMs(lifecycle), "a clock that moves backward never yields a negative duration").toBe(0);
		} finally {
			__setPublicEventHooksForTests(null);
		}
	});

	test("eventSessionId is null when the session is unavailable or the context is stale", () => {
		const stale = {
			get sessionManager(): never {
				throw new Error("stale ctx");
			},
		};
		expect([eventSessionId(undefined), eventSessionId({ sessionManager: { getSessionId: () => "" } }), eventSessionId(stale)]).toStrictEqual([
			null,
			null,
			null,
		]);
	});

	test("newPublicEventId returns fresh opaque IDs, or the injected ones in tests", () => {
		const fresh = [newPublicEventId(), newPublicEventId()];
		let n = 0;
		__setPublicEventHooksForTests({ newId: () => `id-${String(++n)}` });
		try {
			expect([fresh[0] !== fresh[1], typeof fresh[0], newPublicEventId(), newPublicEventId()]).toStrictEqual([true, "string", "id-1", "id-2"]);
		} finally {
			__setPublicEventHooksForTests(null);
		}
	});

	test("utf8Bytes counts UTF-8 bytes, not UTF-16 code units", () => {
		expect([utf8Bytes(""), utf8Bytes("abc"), utf8Bytes("é"), utf8Bytes("✓"), utf8Bytes("😀")]).toStrictEqual([0, 3, 2, 3, 4]);
	});
});

// ── emitPublic through the conformance bus, per observer mode (JS lane, non-vacuous) ──
// Until the families add emission sites, the corpus fixtures exercise behavior isolation only; this
// drives real emitPublic calls through pi's bus with each observer behavior attached, so the
// payload-level isolation assertions see actual emissions.

describe("emitPublic under every observer behavior", () => {
	const MODES: ObserverMode[] = [
		{ name: "baseline", observers: [] },
		{ name: "thrower-first", observers: [{ behavior: "thrower" }, { behavior: "recorder" }] },
		{ name: "mutator-first", observers: [{ behavior: "mutator" }, { behavior: "recorder" }] },
		{ name: "retainer", observers: [{ behavior: "retainer" }, { behavior: "recorder" }] },
		{ name: "async-gated", observers: [{ behavior: "async-gated" }, { behavior: "recorder" }] },
		{ name: "transport-throws", observers: [{ behavior: "recorder" }], faults: ["transport-throws"] },
	];
	const ROUTE_START = {
		sessionId: "session-js",
		spawnId: "call-s1",
		attempt: 1,
		childSessionId: "child-1",
		route: { status: "routed", group: "fast", provider: "probe", modelId: "probe-model" },
		thinkingRequested: "high",
		thinkingEffective: "medium",
		constraintKeys: ["modalities"],
		promptBytes: 9,
		toolCount: 3,
		notebookPages: 2,
		readonly: false,
		liveChildren: 1,
	} as const;

	async function run(mode: ObserverMode): Promise<ModeTrace> {
		const channels = Object.keys(loadContract().manifest.channels);
		const recording = createRecordingBus(mode, channels);
		const owner = {};
		bindPublicEvents(owner, recording.bus);
		__setPublicEventHooksForTests({ epochNow: () => 1_767_225_600_000 });
		try {
			const route: { status: "routed"; group: string; provider: string; modelId: string } = { ...ROUTE_START.route };
			const input = { ...ROUTE_START, route, constraintKeys: [...ROUTE_START.constraintKeys] };
			emitPublic(owner, "schematic:spawn_attempt_start", input);
			route.group = "changed-after-emit";
			input.constraintKeys.push("modalities");
			emitPublic(owner, "schematic:notebook", { sessionId: "session-js", op: "index", origin: "child", spawnId: "call-s1", pageCount: 2, epoch: 3 });
			recording.endStep();
		} finally {
			__setPublicEventHooksForTests(null);
		}
		const evidence = recording.evidence();
		await recording.releaseGates();
		recording.dispose();
		return { mode, trace: { events: [...recording.events], evidence, observations: {} } };
	}

	test("isolates listeners, freezes deeply, emits fresh payloads and never awaits", async () => {
		const traces: ModeTrace[] = [];
		for (const mode of MODES) {
			traces.push(await run(mode));
		}
		const fixture: Fixture = {
			id: "JS-EMIT-001",
			contract: "pi-events/v1",
			protocol: 1,
			title: "emitPublic through the recording bus",
			requirements: ["EV-FREEZE", "EV-FRESH", "OBS-MUTATOR"],
			requires: [],
			steps: [{ act: "emit" }],
			assert: {
				schema: true,
				trace: [
					{
						channel: "schematic:spawn_attempt_start",
						payload: {
							v: 1,
							ts: 1_767_225_600_000,
							...ROUTE_START,
							route: { ...ROUTE_START.route },
							constraintKeys: [...ROUTE_START.constraintKeys],
						},
					},
					{
						channel: "schematic:notebook",
						payload: { v: 1, ts: 1_767_225_600_000, sessionId: "session-js", op: "index", origin: "child", spawnId: "call-s1", pageCount: 2, epoch: 3 },
					},
				],
				noUnexpectedEvents: true,
				observerIsolation: {
					sameObservations: true,
					sameEvents: true,
					sameListenerViews: true,
					mutationsRejected: true,
					freshPayloads: true,
					deepFrozen: true,
					retainedUnchanged: true,
					asyncObserversNotAwaited: true,
				},
			},
		};
		expect(evaluateFixture(fixture, traces)).toStrictEqual([]);
		const mutator = traces.find(({ mode }) => mode.name === "mutator-first");
		expect(mutator?.trace.evidence?.flatMap((item) => item.mutations).length, "the mutator really attempted mutations").toBeGreaterThan(0);
		const gated = traces.find(({ mode }) => mode.name === "async-gated");
		expect(
			gated?.trace.evidence?.map((item) => item.gatedPendingAtStepEnd),
			"gated listeners were still pending when emission returned",
		).toStrictEqual([1, 1]);
	});
});
