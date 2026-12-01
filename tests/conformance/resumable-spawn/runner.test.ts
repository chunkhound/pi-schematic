import { describe, expect, test } from "vitest";
import { join } from "node:path";
import { parse } from "yaml";
import { mkdtemp, mkdir, writeFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { InProcessAdapter } from "./adapters/in-process.js";
import { foldLedger, scanStore } from "./adapters/shared.js";
import { startFakeLlm } from "../../fake-llm/server.js";
import { type Adapter, type FakeLlmControl, observeToolResult, parseTags, TAG_REGEX } from "./adapter.js";
import {
	checkRequirementCoverage,
	type ScenarioResult,
	FIXTURES_DIR,
	formatCoverage,
	formatResults,
	loadRequirements,
	loadScenarioDir,
	loadScenarioFile,
	loadMutants,
	runScenario,
	SCENARIOS_DIR,
	validateScenarioValue,
} from "./runner.js";
import type { Assertion, Scenario, Step, Tier } from "./types.js";

const byId = async (dir: string, id: string) => {
	const l = (await loadScenarioDir(dir)).find((x) => x.scenario?.id === id);
	if (!l?.scenario) {
		throw new Error(`fixture ${id} missing or invalid in ${dir}`);
	}
	return l.scenario;
};

describe("D7 tag parser", () => {
	test("single tag is parsed", () => {
		const t = "Child agent interrupted: x\n[spawn disposition=resumeEligible child=a1b2c3d4]\nWork is saved.";
		expect(observeToolResult("spawn", true, t)).toEqual({
			toolName: "spawn",
			isError: true,
			text: t,
			tagCount: 1,
			tag: { disposition: "resumeEligible", childId: "a1b2c3d4" },
		});
	});
	test("child ids may contain dots and dashes", () => {
		expect(parseTags("[spawn disposition=terminal child=019e-ab.cd_1]")).toEqual([{ disposition: "terminal", childId: "019e-ab.cd_1" }]);
		// underscore is outside [\w.-]? It is inside \w, so the id is kept whole.
	});
	test("no tag / two tags are not 'exactly one'", () => {
		expect(observeToolResult("spawn", false, "success text")).toEqual({ toolName: "spawn", isError: false, text: "success text", tagCount: 0 });
		const two = "[spawn disposition=terminal child=a]\n[spawn disposition=terminal child=b]";
		expect(observeToolResult("spawn", true, two)).toEqual({ toolName: "spawn", isError: true, text: two, tagCount: 2 });
	});
	test("malformed lines do not match", () => {
		for (const bad of [
			"[spawn disposition=resume-eligible child=a]",
			"[spawn disposition=terminal child=]",
			"[spawn  disposition=terminal child=a]",
			"spawn disposition=terminal child=a",
			"[spawn disposition=terminal child=a b]x[",
		]) {
			expect(parseTags(bad), bad).toEqual([]);
		}
	});
	test("regex source is the normative D7 one", () => {
		expect(TAG_REGEX.source).toBe(String.raw`\[spawn disposition=(\w+) child=([\w.-]+)\]`);
	});
});

describe("scenario schema", () => {
	const ok = { id: "X1", requirements: ["R-SUC-1"], when: [{ spawn: { prompt: "p" } }], then: [{ effects: { equals: [] } }] };

	test("a minimal scenario is valid", async () => {
		expect(await validateScenarioValue(ok)).toEqual([]);
	});
	test("rejects malformed scenarios with precise paths", async () => {
		const { requirements: _r, ...noReq } = ok;
		const cases: [unknown, RegExp][] = [
			[{ ...ok, requirements: [] }, /\$\.requirements: needs at least 1/],
			[noReq, /missing required "requirements"/],
			[{ ...ok, when: [{ teleport: {} }] }, /\$\.when\[0\]: unknown property "teleport"/],
			[{ ...ok, when: [{ spawn: {}, abort: {} }] }, /at most 1 properties/],
			[{ ...ok, then: [{ ledger: { events: [1] } }] }, /expected string/],
			[{ ...ok, extra: 1 }, /unknown property "extra"/],
			[{ ...ok, requirements: ["SUC-1"] }, /does not match/],
			[{ ...ok, given: { scripts: { s: [{ http: { status: "503" } }] } } }, /\$\.given\.scripts\.s\[0\]/],
		];
		for (const [value, pattern] of cases) {
			expect((await validateScenarioValue(value)).join("\n")).toMatch(pattern);
		}
	});
	test("invalid fixture files are rejected by the loader", async () => {
		const loaded = await loadScenarioDir(join(FIXTURES_DIR, "invalid"));
		expect(loaded).toHaveLength(3);
		for (const l of loaded) {
			expect(l.scenario, l.file).toBeUndefined();
			expect(l.errors.length, l.file).toBeGreaterThan(0);
		}
	});
	test("every DSL construct the catalog needs validates", async () => {
		const rich: unknown = parse(`
id: Z-all
requirements: [R-ACK-1]
tier: host
given:
  parent: { persisted: true, model: fake/fake-a }
  scripts: { s1: [{ toolCall: { name: effect, args: { key: k1, sideEffect: "outage:refuse" } } }, { http: { status: 503 } }, { reply: done }, hang, { slow: { ms: 5, then: { reply: x } } }] }
  defaultScript: [{ reply: x }]
  ui: { present: true, confirmAnswer: yes }
  modelAvailability: { fake/fake-b: false }
  groups: { review: ["fake/fake-b:high"] }
  retries: { enabled: true, maxRetries: 3, providerMaxRetries: 0 }
when:
  - spawn: { prompt: "⟦script:s1⟧ x", group: review, thinking: high, background: bg }
  - spawn: { resume: "$c1" }
  - command: { name: spawn-ack, args: "$c1" }
  - abort: {}
  - outage: { mode: refuse }
  - release: {}
  - capture: { var: c1, from: lastToolResult.tag.childId }
  - crash: {}
  - restart: { reason: startup }
  - newSession: {}
  - setReadonly: true
  - setModelAvailable: { model: fake/fake-b, available: false }
  - setParentModel: fake/fake-b
  - parallel: [{ spawn: { resume: a } }, { spawn: { resume: b } }]
  - mark: m1
  - join: bg
  - waitFor: { openStreams: 1 }
then:
  - effects: { equals: [k1] }
  - ledger: { child: "$c1", events: [started, "failed:resumeEligible", resumed, succeeded] }
  - store: { child: "$c1", exists: true }
  - requests: { script: s1, count: 3, lastUserContains: x, toolResultContains: "ok:k1" }
  - parentRequests: { count: 1 }
  - lastToolResult: { isError: true, tag: { disposition: resumeEligible, childId: "$c1" }, contains: x, notContains: y }
  - notifications: { contains: [{ level: warning, text: fallback }] }
  - parentSessionDigest: { unchangedSince: m1 }
  - noRequests: { script: s1 }
`);
		expect(await validateScenarioValue(rich)).toEqual([]);
	});
});

describe("DSL: round-2 resumable-spawn assertions", () => {
	test("validates own-line tags, remediation regex exclusion, original-parent ledger, and switchSession", async () => {
		const sc = {
			id: "R2",
			requirements: ["R-MSG-1"],
			when: [{ capture: { var: "parent", from: "parentSession" } }, { newSession: {} }, { switchSession: { to: "$parent" } }],
			then: [
				{ ledger: { session: "$parent", child: "c", includes: ["started"] } },
				{ lastToolResult: { tag: { disposition: "terminal", childId: "c", ownLine: true }, notMatches: "\\bresume\\b" } },
			],
		};
		expect(await validateScenarioValue(sc)).toEqual([]);
	});
	test("rejects malformed switchSession and tag ownLine values", async () => {
		const base = { id: "R2bad", requirements: ["R-MSG-1"], when: [{ switchSession: {} }], then: [{ effects: { equals: [] } }] };
		expect((await validateScenarioValue(base)).join("\n")).toMatch(/switchSession.*missing required "to"/);
		const malformed = {
			...base,
			when: [{ spawn: { prompt: "x" } }],
			then: [{ lastToolResult: { tag: { disposition: "terminal", childId: "c", ownLine: false } } }],
		};
		expect((await validateScenarioValue(malformed)).join("\n")).toMatch(/ownLine/);
	});
});

describe("runner against the real in-process adapter", () => {
	test("smoke: plain spawn success returns child text and no D7 tag", async () => {
		const r = await runScenario(await byId(join(FIXTURES_DIR, "smoke"), "S1-plain-spawn-success"));
		expect(r.failures, formatResults([r])).toEqual([]);
		expect(r.status).toBe("pass");
	});

	test("smoke: child effect tool runs once and its result reaches the next request", async () => {
		const r = await runScenario(await byId(join(FIXTURES_DIR, "smoke"), "S2-effect-then-reply"));
		expect(r.failures, formatResults([r])).toEqual([]);
		expect(r.status).toBe("pass");
	});

	test("runner reports an unconsumed script as failure", async () => {
		const r = await runScenario(await byId(join(FIXTURES_DIR, "negative"), "N1-unconsumed-script"));
		expect(r.status).toBe("fail");
		expect(r.failures.join("\n")).toMatch(/script s1 left unconsumed steps[\s\S]*expected: "2 requests"[\s\S]*actual: {3}"1 requests"/);
	});

	test("runner reports an exhausted script as failure", async () => {
		const r = await runScenario(await byId(join(FIXTURES_DIR, "negative"), "N2-exhausted-script"));
		expect(r.status).toBe("fail");
		expect(r.failures.join("\n")).toMatch(/script exhausted/);
	});

	test("failed assertions print expected/actual diffs and absent feature is a failure, not a crash", async () => {
		const r = await runScenario(await byId(join(FIXTURES_DIR, "negative"), "N3-wrong-assertion"));
		expect(r.status).toBe("fail");
		const text = r.failures.join("\n");
		expect(text).toMatch(/expected exactly one D7 tag line[\s\S]*expected: 1[\s\S]*actual: {3}0/);
		expect(text).toMatch(/ledger events for nope/);
		expect(text).toMatch(/store: child nope exists/);
		expect(text).not.toMatch(/scenario aborted/);
	});

	test("host-only scenarios are explicitly skipped in-process", async () => {
		const r = await runScenario(await byId(join(FIXTURES_DIR, "negative"), "N4-host-only"));
		expect(r.status).toBe("skip");
		expect(r.skipReason).toMatch(/tier "host" is not supported by adapter in-process/);
	});

	test("a $var that was never captured fails the scenario loudly", async () => {
		const sc = await byId(join(FIXTURES_DIR, "smoke"), "S1-plain-spawn-success");
		const bad = { ...sc, id: "X-badvar", then: [{ ledger: { child: "$never" } }] };
		const r = await runScenario(bad);
		expect(r.status).toBe("fail");
		expect(r.failures.join("\n")).toMatch(/unknown variable \$never/);
	});

	test("anyOf accepts a complete passing alternative", async () => {
		const sc = await byId(join(FIXTURES_DIR, "smoke"), "S1-plain-spawn-success");
		const r = await runScenario({
			...sc,
			id: "X-anyof",
			then: [{ anyOf: [[{ lastToolResult: { contains: "absent-text" } }], [{ lastToolResult: { tag: "none", contains: "child says hello" } }]] }],
		});
		expect(r.failures, formatResults([r])).toEqual([]);
		expect(r.status).toBe("pass");
	});
});

describe("requirement coverage", () => {
	test("requirements.yaml loads and has unique R-* ids", async () => {
		const reqs = await loadRequirements();
		expect(reqs.length).toBeGreaterThan(10);
		expect(new Set(reqs.map((r) => r.id)).size).toBe(reqs.length);
		for (const r of reqs) {
			expect(r.id).toMatch(/^R-[A-Z]+-[0-9]+$/);
		}
	});
	test("coverage check flags uncovered and unknown ids (pure function)", async () => {
		const reqs = await loadRequirements();
		const sc = (await loadScenarioDir(join(FIXTURES_DIR, "smoke"))).flatMap((l) => (l.scenario ? [l.scenario] : []));
		const rep = checkRequirementCoverage([...sc, { id: "u", requirements: ["R-NOPE-9"], when: [], then: [] }], reqs);
		expect(rep.ok).toBe(false);
		expect(rep.covered["R-SUC-1"]).toContain("S1-plain-spawn-success");
		expect(rep.uncovered).toContain("R-KEEP-1");
		expect(rep.unknown).toEqual([{ scenario: "u", id: "R-NOPE-9" }]);
		expect(formatCoverage(rep)).toMatch(/✗ uncovered R-KEEP-1/);
	});
	test("every real scenario validates and requirements and mutants map to declared ids", async () => {
		const loaded = await loadScenarioDir(SCENARIOS_DIR);
		expect(loaded.filter((l) => !l.scenario).map((l) => `${l.file}: ${l.errors.join("; ")}`)).toEqual([]);
		const scenarios = loaded.flatMap((l) => (l.scenario ? [l.scenario] : []));
		const rep = checkRequirementCoverage(scenarios, await loadRequirements());
		expect(rep.ok, formatCoverage(rep)).toBe(true);
		const ids = new Set(scenarios.map((s) => s.id));
		const mutants = await loadMutants();
		expect(mutants.map((m) => m.id)).toEqual(Array.from({ length: 19 }, (_, i) => `M${i + 1}`));
		expect(mutants.filter((mutant) => !mutant.scenarios.every((id) => ids.has(id))).map((mutant) => `${mutant.id}: ${mutant.scenarios.join(", ")}`)).toEqual(
			[],
		);
	});
});

test("loadScenarioFile surfaces YAML syntax errors", async () => {
	const l = await loadScenarioFile(join(FIXTURES_DIR, "does-not-exist.yaml")).catch((e: unknown) => ({ errors: [String(e)] }));
	expect(l.errors.length).toBeGreaterThan(0);
});

// ── DSL feature regression tests (positive passes; negative must fail with a specific message) ──

const SMOKE = join(FIXTURES_DIR, "smoke");
const NEG = join(FIXTURES_DIR, "negative");
/** Runs a scenario that must pass; returns its status so callers keep a visible assertion. */
const pass = async (dir: string, id: string) => {
	const r = await runScenario(await byId(dir, id));
	expect(r.failures, formatResults([r])).toEqual([]);
	expect(r.status).toBe("pass");
	return r.status;
};
/** Runs a negative scenario that must fail with every pattern; returns status and failure text. */
const failWith = async (id: string, ...patterns: RegExp[]) => {
	const r = await runScenario(await byId(NEG, id));
	expect(r.status, formatResults([r])).toBe("fail");
	const text = r.failures.join("\n");
	for (const p of patterns) {
		expect(text).toMatch(p);
	}
	return { status: r.status, text };
};
/** Expanded matrix scenarios of `dir` whose id starts with `prefix`. */
const expanded = async (dir: string, prefix: string): Promise<Scenario[]> =>
	(await loadScenarioDir(dir)).flatMap((l) => {
		const s = l.scenario;
		return s?.id.startsWith(prefix) === true ? [s] : [];
	});

describe("DSL: expect step", () => {
	test("positive", async () => {
		expect(await pass(SMOKE, "F1-expect-step")).toBe("pass");
	});
	test("negative: failing inline expect fails although `then` holds", async () => {
		expect((await failWith("F1N-expect-step-fails", /lastToolResult lacks text[\s\S]*expected: "NOT-THERE-XYZ"/)).status).toBe("fail");
	});
});

describe("DSL: toolResults", () => {
	test("positive: all + background", async () => {
		expect(await pass(SMOKE, "F2-tool-results")).toBe("pass");
	});
	test("negative: unknown background name", async () => {
		expect((await failWith("F2N-unknown-bg", /scenario aborted[\s\S]*toolResults: no background step named nope/)).status).toBe("fail");
	});
	test("negative: count/each/any mismatches", async () => {
		expect((await failWith("F2N-wrong", /toolResults count[\s\S]*expected: 5/, /toolResults each/, /toolResults any/)).status).toBe("fail");
	});
	test("negative: tag matcher", async () => {
		expect((await failWith("F2N-tag", /toolResults any/)).status).toBe("fail");
	});
});

describe("DSL: requests anyMessage / noMessage", () => {
	test("positive", async () => {
		expect(await pass(SMOKE, "F3-requests-messages")).toBe("pass");
	});
	test("negative: anyMessage on absent text", async () => {
		expect((await failWith("F3N-any-absent", /no message matches[\s\S]*absent-text-qq/)).status).toBe("fail");
	});
	test("negative: noMessage on present text (user + tool roles)", async () => {
		const { text: t } = await failWith("F3N-no-present", /forbidden message matches[\s\S]*"role":"user"/);
		expect((t.match(/forbidden message matches/g) ?? []).length).toBe(2);
	});
});

describe("DSL: uiPrompts", () => {
	test("positive", async () => {
		expect(await pass(SMOKE, "F4-ui-prompts")).toBe("pass");
	});
	test("negative: wrong count/each/any", async () => {
		expect((await failWith("F4N-wrong", /UI prompt \(confirm\) count[\s\S]*expected: 3/, /UI prompts each/, /UI prompts any/)).status).toBe("fail");
	});
	test("negative: each over zero prompts is not vacuous", async () => {
		expect((await failWith("F4N-vacuous", /UI prompts each: no prompts to check/)).status).toBe("fail");
	});
});

describe("DSL: sessionList", () => {
	test("positive: children absent, parent present", async () => {
		expect(await pass(SMOKE, "F5-session-list")).toBe("pass");
	});
	test("negative: parent id asserted absent", async () => {
		expect((await failWith("F5N-parent-absent", /sessionList child presence[\s\S]*expected: false/)).status).toBe("fail");
	});
	test("a child/absent half-assertion cannot pass silently", async () => {
		const sc = await byId(SMOKE, "F5-session-list");
		const r = await runScenario({ ...sc, id: "X-half", then: [{ sessionList: { child: "x" } }] });
		expect(r.failures.join("\n")).toMatch(/`child` and `absent` must be given together/);
	});
});

describe("DSL: given.parent.tools / setParentTools", () => {
	test("positive", async () => {
		expect(await pass(SMOKE, "F6-parent-tools")).toBe("pass");
	});
	test("negative: wrong tool list", async () => {
		expect((await failWith("F6N-wrong", /tool list must not include effect/)).status).toBe("fail");
	});
	test("negative: unknown tool name", async () => {
		expect((await failWith("F6N-unknown", /setParentTools: unknown tool\(s\) no-such-tool/)).status).toBe("fail");
	});
});

describe("DSL: matrix", () => {
	test("expands to <id>[<name>] with substitution", async () => {
		const loaded = await expanded(SMOKE, "F7-matrix[");
		expect(loaded.map((x) => x.id)).toEqual(["F7-matrix[one]", "F7-matrix[two]"]);
		const json = JSON.stringify(loaded[1]);
		expect(json).toContain("word-beta");
		expect(json).not.toContain("case.word");
		expect(loaded[0]?.matrix).toBeUndefined();
		const statuses = await Promise.all(loaded.map((x) => pass(SMOKE, x.id)));
		expect(statuses).toEqual(["pass", "pass"]);
	});
	test("each expanded case is judged on its own substituted values", async () => {
		const results = await Promise.all((await expanded(SMOKE, "F7-matrix[")).map((x) => runScenario(x)));
		// the fixture's script replies with the case word, so both cases pass
		expect(results.map((r) => r.status)).toEqual(["pass", "pass"]);
	});
	test("negative: only the mismatching case fails", async () => {
		const loaded = await expanded(NEG, "F7N-matrix[");
		expect(loaded.map((x) => x.id)).toEqual(["F7N-matrix[ok]", "F7N-matrix[bad]"]);
		const results = await Promise.all(loaded.map((x) => runScenario(x)));
		expect(results.map((r) => r.status)).toEqual(["pass", "fail"]);
		expect(results[1]?.failures.join("\n")).toMatch(/lastToolResult lacks text[\s\S]*expected: "word-beta"/);
	});
	test("unknown ${case.key} is a load error, not a silent pass", async () => {
		const dir = await mkdtemp(join(tmpdir(), "matrix-"));
		try {
			await writeFile(
				join(dir, "m.yaml"),
				`id: M1
matrix: { case: [{ name: a, word: x }] }
requirements: [R-SUC-1]
when: [{ spawn: { prompt: "\${case.nope}" } }]
then: [{ effects: { equals: [] } }]
`,
			);
			const [l] = await loadScenarioDir(dir);
			expect(l.scenario).toBeUndefined();
			expect(l.errors.join("\n")).toMatch(/matrix expansion error: matrix case a: unknown value nope/);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
	test("duplicate expanded ids are reported", async () => {
		const dir = await mkdtemp(join(tmpdir(), "dup-"));
		try {
			const body = (id: string) => `id: ${id}\nrequirements: [R-SUC-1]\nwhen: [{ spawn: { prompt: x } }]\nthen: [{ effects: { equals: [] } }]\n`;
			await writeFile(join(dir, "a.yaml"), body("D1"));
			await writeFile(join(dir, "b.yaml"), body("D1"));
			const ls = await loadScenarioDir(dir);
			expect(ls.flatMap((l) => l.errors).join("\n")).toMatch(/duplicate scenario id D1/);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("tiers: unsupported capabilities", () => {
	test("stdio in core fails (never skips)", async () => {
		const r = await runScenario(await byId(NEG, "F8N-stdio-core"));
		expect(r.status).toBe("fail");
		expect(r.failures.join("\n")).toMatch(/stdio capture requires the host tier/);
	});
	test("navigateBranch in core fails", async () => {
		const r = await runScenario(await byId(NEG, "F8N-navigate-core"));
		expect(r.status).toBe("fail");
		expect(r.failures.join("\n")).toMatch(/navigateBranch requires host tier/);
	});
	test("stdio/navigateBranch in tier host are skipped", async () => {
		const r = await runScenario(await byId(NEG, "F8N-stdio-host"));
		expect(r.status).toBe("skip");
		expect(r.skipReason).toMatch(/tier "host" is not supported by adapter in-process/);
	});
	test("host scenario whose adapter DOES support host tier but throws UnsupportedByAdapter is skipped", async () => {
		const sc = await byId(NEG, "F8N-stdio-host");
		const r = await runScenario(sc, {
			createAdapter: (c) => {
				const a = new InProcessAdapter(c);
				(a as { tiers: readonly Tier[] }).tiers = ["core", "host"];
				return a;
			},
		});
		expect(r.status).toBe("skip");
		expect(r.skipReason).toMatch(/unsupported by adapter in-process: navigateBranch requires host tier/);
	});
});

describe("coverage classification", () => {
	test("covered-by-pass vs only-skipped vs uncovered", () => {
		const reqs = [{ id: "R-AAA-1" }, { id: "R-BBB-1" }, { id: "R-CCC-1" }, { id: "R-DDD-1" }];
		const mk = (id: string, requirements: string[]): Scenario => ({ id, requirements, when: [], then: [] });
		const scs = [mk("p", ["R-AAA-1"]), mk("s", ["R-BBB-1"]), mk("f", ["R-CCC-1"]), mk("p2", ["R-AAA-1", "R-BBB-1"])];
		const res: ScenarioResult[] = [
			{ id: "p", status: "pass", failures: [], durationMs: 0 },
			{ id: "s", status: "skip", failures: [], durationMs: 0 },
			{ id: "f", status: "fail", failures: ["x"], durationMs: 0 },
			{ id: "p2", status: "skip", failures: [], durationMs: 0 },
		];
		const rep = checkRequirementCoverage(scs, reqs, res);
		expect({
			coveredA: rep.covered["R-AAA-1"],
			coveredB: rep.covered["R-BBB-1"],
			skippedB: rep.onlySkipped["R-BBB-1"],
			skippedC: rep.onlySkipped["R-CCC-1"], // failed is neither covered nor skipped
			uncovered: rep.uncovered,
			ok: rep.ok,
		}).toEqual({
			coveredA: ["p"],
			coveredB: [],
			skippedB: ["s", "p2"],
			skippedC: [],
			uncovered: ["R-BBB-1", "R-CCC-1", "R-DDD-1"],
			ok: false,
		});
		const text = formatCoverage(rep);
		for (const line of [/✓ covered-by-pass R-AAA-1: p/, /~ only-skipped R-BBB-1: s, p2/, /✗ uncovered R-CCC-1/, /✗ uncovered R-DDD-1/]) {
			expect(text).toMatch(line);
		}
		// a scenario that did not run at all is not coverage
		expect(checkRequirementCoverage([mk("x", ["R-AAA-1"])], [{ id: "R-AAA-1" }], []).covered["R-AAA-1"]).toEqual([]);
		// without results (static check) everything named counts
		expect(checkRequirementCoverage([mk("x", ["R-AAA-1"])], [{ id: "R-AAA-1" }]).ok).toBe(true);
	});
});

describe("in-process ledger reader / store scanner", () => {
	const entry = (id: string, parentId: string | null, data?: unknown, customType = "pi-schematic-spawn") =>
		JSON.stringify(data === undefined ? { type: "message", id, parentId } : { type: "custom", customType, id, parentId, data });
	test("folds only the ACTIVE branch (abandoned branch excluded, order kept, foreign customType ignored)", () => {
		const raw = [
			JSON.stringify({ type: "session", id: "sess" }),
			entry("e1", null),
			entry("e2", "e1", { childId: "c1", event: "started" }),
			entry("e3", "e2", { childId: "c1", event: "failed", disposition: "resumeEligible" }),
			// abandoned branch off e2
			entry("x1", "e2", { childId: "ghost", event: "started" }),
			entry("x2", "x1", { childId: "ghost", event: "succeeded" }),
			// active branch continues from e3 (last line = leaf)
			entry("e4", "e3", { childId: "c1", event: "other-type" }, "someone-else"),
			entry("e5", "e4", { childId: "c1", event: "resumed" }),
			"not json at all",
			entry("e6", "e5", { event: "no-child-id" }),
			entry("e7", "e6", { childId: "c1", event: "succeeded" }),
		].join("\n");
		expect(foldLedger(raw)).toEqual([
			{ childId: "c1", event: "started" },
			{ childId: "c1", event: "failed", disposition: "resumeEligible" },
			{ childId: "c1", event: "resumed" },
			{ childId: "c1", event: "succeeded" },
		]);
	});
	test("the leaf is the LAST entry: switching to the other branch flips the result", () => {
		const raw = [entry("e1", null), entry("e2", "e1", { childId: "a", event: "started" }), entry("x1", "e1", { childId: "b", event: "started" })].join("\n");
		expect(foldLedger(raw).map((e) => e.childId)).toEqual(["b"]);
		expect(foldLedger("")).toEqual([]);
	});
	test("scanStore finds spawn/**/<ts>_<id>.jsonl recursively, excluding the parent file", async () => {
		const root = await mkdtemp(join(tmpdir(), "store-"));
		try {
			await mkdir(join(root, "spawn", "nested"), { recursive: true });
			await writeFile(join(root, "2026-01-01T00-00-00-000Z_parentid.jsonl"), "{}");
			await writeFile(join(root, "spawn", "2026-01-01T00-00-01-000Z_child.a-1.jsonl"), "{}");
			await writeFile(join(root, "spawn", "nested", "2026-01-01T00-00-02-000Z_child2.jsonl"), "{}");
			await writeFile(join(root, "spawn", "notes.txt"), "x");
			expect(await scanStore(join(root, "spawn"))).toEqual([
				{ childId: "child.a-1", exists: true },
				{ childId: "child2", exists: true },
			]);
			expect(await scanStore(join(root, "missing"))).toEqual([]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("notifications and error paths", () => {
	test("notifications are captured with ui.present=false, confirm prompts are not", async () => {
		expect(await pass(SMOKE, "F11-notify-no-ui")).toBe("pass");
	});
	test("negative: notifications none after a notify-emitting command", async () => {
		expect((await failWith("F11N-notify-none", /notifications must be empty[\s\S]*readonly/)).status).toBe("fail");
	});
	test("ui.present=false binds no UI (ctx.hasUI false); present=true binds one", async () => {
		expect(await pass(SMOKE, "F14-headless-no-ui")).toBe("pass");
		expect(await pass(SMOKE, "F14-ui-present")).toBe("pass");
		expect((await failWith("F14N-headless-wrong", /lastToolResult lacks text[\s\S]*hasUI:true[\s\S]*hasUI:false/)).status).toBe("fail");
	});
	test("notifications assertion with ui.present=false is a runner error", async () => {
		expect((await failWith("F14N-notify-headless", /scenario aborted[\s\S]*unobservable with given\.ui\.present=false/)).status).toBe("fail");
	});
	test("unknown slash command fails the scenario", async () => {
		expect((await failWith("F13N-unknown-command", /scenario aborted[\s\S]*unknown command \/unknown-command/)).status).toBe("fail");
	});
	test("parent LLM failure fails the scenario", async () => {
		expect((await failWith("F13N-parent-exception", /scenario aborted[\s\S]*parent prompt failed: Connection error/)).status).toBe("fail");
	});
	test("timed-out scenario fails and tears down: no open streams, no stray requests afterwards", async () => {
		let openAtStop = -1;
		const sc = await byId(NEG, "F12N-timeout");
		const r = await runScenario(sc, {
			createAdapter: (c) => {
				const a = new InProcessAdapter(c);
				const stop = a.stop.bind(a);
				a.stop = async () => {
					openAtStop = (await a.fake.state()).openStreams;
					await stop();
				};
				return a;
			},
		});
		expect(r.status).toBe("fail");
		expect(r.failures.join("\n")).toMatch(/scenario timed out after 600 ms/);
		expect(r.durationMs).toBeLessThan(10_000);
		expect(openAtStop).toBe(0);
	});
});

describe("abort, marks, capture, scoped outage, ledger modes, nested artifacts", () => {
	test("abort step: aborted parent turn is expected, not a failure; assertions still apply", async () => {
		expect(await pass(SMOKE, "F15-abort")).toBe("pass");
		expect((await failWith("F15N-abort-wrong", /request count[\s\S]*expected: 2[\s\S]*actual: {3}1/)).status).toBe("fail");
	});
	test("without an abort step a hanging child is not silently accepted (timeout)", async () => {
		expect((await failWith("F12N-timeout", /timed out/)).status).toBe("fail");
	});
	test("mark/since: noRequests without script covers parent + children; requests honour since", async () => {
		expect(await pass(SMOKE, "F16-mark-norequests")).toBe("pass");
		const { text: t1 } = await failWith("F16N-norequests-parent", /noRequests \(any script, parent included\) since m[\s\S]*:default/);
		expect(t1).toMatch(/:s1/);
		expect((await failWith("F16N-norequests-script", /noRequests\[s1\] since m/, /request count[\s\S]*expected: 0/)).status).toBe("fail");
	});
	test("peakConcurrency: parallel spawns overlap; sequential ones do not", async () => {
		expect(await pass(SMOKE, "F20-peak-concurrency")).toBe("pass");
		expect((await failWith("F20N-peak-concurrency-serial", /peak concurrent fake-LLM requests[\s\S]*expected: "?>= 2"?[\s\S]*actual: {3}1/)).status).toBe(
			"fail",
		);
	});
	test("capture failure aborts the scenario immediately", async () => {
		const { text } = await failWith("F17N-capture-fails", /scenario aborted[\s\S]*capture c1 from lastToolResult\.tag\.childId: no non-empty string/);
		expect(text).not.toMatch(/effects/);
	});
	test("script-scoped outage spares the parent; unscoped outage kills it", async () => {
		expect(await pass(SMOKE, "F18-scoped-outage")).toBe("pass");
		expect((await failWith("F18N-global-outage", /scenario aborted[\s\S]*parent prompt failed/)).status).toBe("fail");
	});
	test("setModelAvailable(false) mid-scenario removes the model from route resolution", async () => {
		expect(await pass(SMOKE, "F19-model-unavailable-midrun")).toBe("pass");
		expect((await failWith("F19N-model-still-available", /lastToolResult/)).status).toBe("fail");
	});
	test("ledger: `events` is the exact ordered list, `includes` a subsequence", async () => {
		const run = (then: Assertion[]) =>
			runScenario(
				{ id: "L", requirements: ["R-REG-1"], when: [{ mark: "m" }], then },
				{
					createAdapter: (c) => {
						const a = new InProcessAdapter(c);
						a.ledger = () =>
							Promise.resolve([
								{ childId: "c", event: "started" },
								{ childId: "c", event: "failed", disposition: "resumeEligible" },
								{ childId: "c", event: "resumed" },
								{ childId: "c", event: "succeeded" },
							]);
						return a;
					},
				},
			);
		const exact = await run([
			{ ledger: { child: "c", events: ["started", "failed:resumeEligible", "resumed", "succeeded"] } },
			{ ledger: { child: "c", includes: ["started", "succeeded"] } },
		]);
		expect(exact.status).toBe("pass");
		const sub = await run([{ ledger: { child: "c", events: ["started", "succeeded"] } }]);
		expect(sub.status).toBe("fail");
		expect(sub.failures.join("\n")).toMatch(/ledger events for c/);
		const bad = await run([{ ledger: { child: "c", includes: ["succeeded", "started"] } }]);
		expect(bad.failures.join("\n")).toMatch(/ledger lacks ordered events/);
		const unknownKey = { containsInOrder: ["started"] };
		const invalid = await run([{ ledger: { child: "c", ...unknownKey } }]);
		expect(invalid.failures.join("\n")).toMatch(/invalid scenario/);
	});
	test("deleteArtifact removes nested spawn/** files for that child only", async () => {
		const dir = await mkdtemp(join(tmpdir(), "del-"));
		const fake = await startFakeLlm({ port: 0 });
		try {
			const root = join(dir, "sessions", "spawn");
			await mkdir(join(root, "a", "b"), { recursive: true });
			await writeFile(join(root, "a", "b", "2026_victim.jsonl"), "{}");
			await writeFile(join(root, "2026_flat.jsonl"), "{}");
			await writeFile(join(root, "a", "2026_other.jsonl"), "{}");
			const a = new InProcessAdapter({ fake, dir });
			await a.deleteArtifact("victim");
			await a.deleteArtifact("flat");
			expect((await scanStore(root)).map((x) => x.childId)).toEqual(["other"]);
			await a.deleteArtifact("absent");
			expect((await scanStore(root)).map((x) => x.childId)).toEqual(["other"]);
			const before = (await stat(join(root, "a", "2026_other.jsonl"))).mtimeMs;
			await a.ageArtifacts(400);
			expect(Math.round((before - (await stat(join(root, "a", "2026_other.jsonl"))).mtimeMs) / 86_400_000)).toBe(400);
		} finally {
			await fake.close();
			await rm(dir, { recursive: true, force: true });
		}
	});
});

// ── host-tier runner behaviour (fake adapter; no pi process) ───────────────

type StubAdapter = Adapter & { calls: string[] };
function stubAdapter(overrides: Partial<Adapter> = {}) {
	const calls: string[] = [];
	let crashRequested = false;
	const fake: FakeLlmControl = {
		url: "http://stub",
		arm: () => Promise.resolve(),
		setDefault: () => Promise.resolve(),
		outage: () => Promise.resolve(),
		release: () => Promise.resolve(),
		reset: () => Promise.resolve(),
		requests: () => Promise.resolve([]),
		state: () =>
			Promise.resolve({
				cursors: {},
				defaultCursor: 0,
				outage: { mode: "off" },
				openStreams: 0,
				peakInflight: 0,
				exhausted: [],
				crashRequested,
				requestCount: 0,
				pendingTimers: 0,
			}),
	};
	const a: StubAdapter = {
		name: "stub",
		tiers: ["core", "host"],
		fake,
		calls,
		start: () => Promise.resolve(),
		stop: () => Promise.resolve(),
		abortCurrent: () => Promise.resolve(),
		crash: () => {
			calls.push("crash");
			return Promise.resolve();
		},
		restart: (r: string) => {
			calls.push(`restart:${r}`);
			return Promise.resolve();
		},
		navigateBranch: (id: string) => {
			calls.push(`navigate:${id}`);
			return Promise.resolve();
		},
		newSession: () => Promise.resolve(),
		switchSession: () => Promise.resolve(),
		callTools: () => Promise.resolve([]),
		prompt: () => Promise.resolve(),
		command: () => Promise.resolve(),
		setReadonly: () => Promise.resolve(),
		setModelAvailable: () => Promise.resolve(),
		setParentModel: () => Promise.resolve(),
		deleteArtifact: () => Promise.resolve(),
		ageArtifacts: () => Promise.resolve(),
		setParentTools: () => Promise.resolve(),
		stdio: () => ({ stdout: "", stderr: "noise" }),
		spawn: async () => {
			calls.push("spawn");
			await new Promise((_r, rej) =>
				setTimeout(() => {
					rej(new Error("pi process exited"));
				}, 30),
			);
			return [];
		},
		toolResults: () => [],
		lastToolResult: () => undefined,
		ledger: () => Promise.resolve([]),
		store: () => Promise.resolve([]),
		notifications: () => [],
		uiPrompts: () => [],
		sessionList: () => Promise.resolve([]),
		effects: () => Promise.resolve([]),
		parentSessionDigest: () => Promise.resolve("d"),
		parentSessionHandle: () => undefined,
		...overrides,
	};
	return {
		a,
		setCrashRequested: (v: boolean) => {
			crashRequested = v;
		},
	};
}
const hostScenario = (when: Step[], then: Assertion[] = [{ effects: { count: 0 } }], extra: Partial<Scenario> = {}): Scenario => ({
	id: "HX",
	tier: "host",
	requirements: ["R-RST-1"],
	when,
	then,
	...extra,
});

describe("host-tier steps in the runner (fake adapter)", () => {
	test("crash/restart/navigateBranch/stdio steps dispatch to the adapter", async () => {
		const { a } = stubAdapter();
		const r = await runScenario(hostScenario([{ navigateBranch: "x" }, { crash: {} }, { restart: { reason: "reload" } }], [{ stdio: { empty: true } }]), {
			createAdapter: () => a,
		});
		expect(a.calls).toEqual(["navigate:x", "crash", "restart:reload"]);
		expect(r.status).toBe("fail");
		expect(r.failures.join("\n")).toMatch(/stdio must be empty[\s\S]*noise/);
	});
	test("join after crash tolerates the killed background step; without a crash a rejection fails", async () => {
		const when = (crash: boolean) => [{ spawn: { prompt: "p", background: "bg" } }, ...(crash ? [{ crash: {} }] : []), { join: "bg" }];
		const ok = await runScenario(hostScenario(when(true)), { createAdapter: () => stubAdapter().a });
		expect(ok.failures.filter((f) => f.includes("pi process exited"))).toEqual([]);
		const bad = await runScenario(hostScenario(when(false)), { createAdapter: () => stubAdapter().a });
		expect(bad.failures.join("\n")).toMatch(/scenario aborted[\s\S]*pi process exited/);
	});
	test("crash tolerance covers only steps still running at the crash: an earlier rejection stays an error", async () => {
		// The background spawn rejects after 30 ms; the crash happens only after it already failed.
		const when = [{ spawn: { prompt: "p", background: "bg" } }, { waitFor: { timeoutMs: 80, requests: 1 } }];
		const late = await runScenario(hostScenario([...when.slice(0, 1), { mark: "m" }, { crash: {} }, { join: "bg" }]), { createAdapter: () => stubAdapter().a });
		expect(late.failures.join("\n")).not.toMatch(/pi process exited/);
		const { a } = stubAdapter();
		const sleepStep = async () => {
			await new Promise((r) => setTimeout(r, 60));
		};
		a.newSession = sleepStep; // `newSession` as a plain 60 ms delay step in the stub
		const early = await runScenario(hostScenario([when[0], { newSession: {} }, { crash: {} }, { join: "bg" }]), { createAdapter: () => a });
		expect(early.failures.join("\n")).toMatch(/scenario aborted[\s\S]*pi process exited/);
		const { a: b } = stubAdapter();
		b.newSession = sleepStep;
		const unjoined = await runScenario(hostScenario([when[0], { newSession: {} }, { crash: {} }]), { createAdapter: () => b });
		expect(unjoined.failures.join("\n")).toMatch(/background step bg rejected and was never joined/);
	});
	test("notifications `since` judges only notifications after the mark", async () => {
		const notes: { level: string; text: string }[] = [{ level: "info", text: "pre-crash noise" }];
		const { a } = stubAdapter({
			notifications: () => [...notes],
			crash: () => {
				notes.push({ level: "info", text: "after" });
				return Promise.resolve();
			},
		});
		const sc = (then: Assertion[]) => hostScenario([{ mark: "m" }, { crash: {} }], then);
		expect((await runScenario(sc([{ notifications: { since: "m", count: 1, contains: [{ text: "after" }] } }]), { createAdapter: () => a })).failures).toEqual(
			[],
		);
		const pre = await runScenario(sc([{ notifications: { since: "m", contains: [{ text: "pre-crash" }] } }]), {
			createAdapter: () => stubAdapter({ notifications: () => [...notes] }).a,
		});
		expect(pre.failures.join("\n")).toMatch(/notification missing since m/);
		const none = await runScenario(sc([{ notifications: { since: "m", none: true } }]), { createAdapter: () => a });
		expect(none.failures.join("\n")).toMatch(/notifications since m must be empty/);
		const vacuous = await runScenario(sc([{ notifications: { since: "m" } }]), { createAdapter: () => a });
		expect(vacuous.failures.join("\n")).toMatch(/checks nothing/);
		const unknown = await runScenario(sc([{ notifications: { since: "nope", none: true } }]), { createAdapter: () => a });
		expect(unknown.failures.join("\n")).toMatch(/no mark named nope/);
	});
	test("an unjoined background step that rejected after a crash is not a failure", async () => {
		const r = await runScenario(hostScenario([{ spawn: { prompt: "p", background: "bg" } }, { crash: {} }, { waitFor: { timeoutMs: 100, requests: 0 } }]), {
			createAdapter: () => stubAdapter().a,
		});
		expect(r.failures.join("\n")).not.toMatch(/never joined/);
	});
	test("crashParent invariant: handled once a crash step ran, unhandled otherwise", async () => {
		const mk = () => {
			const s = stubAdapter();
			s.setCrashRequested(true);
			return s.a;
		};
		const handled = await runScenario(hostScenario([{ crash: {} }]), { createAdapter: mk });
		expect(handled.failures.join("\n")).not.toMatch(/did not handle/);
		const unhandled = await runScenario(hostScenario([{ mark: "m" }]), { createAdapter: mk });
		expect(unhandled.failures.join("\n")).toMatch(/requested a parent crash/);
	});
	test("fake state is read through the adapter's async control (waitFor, exhausted invariant)", async () => {
		const { a } = stubAdapter();
		let polls = 0;
		a.fake.state = () => {
			polls++;
			return Promise.resolve({
				cursors: {},
				defaultCursor: 0,
				outage: { mode: "off" },
				openStreams: polls >= 3 ? 1 : 0,
				peakInflight: 0,
				exhausted: polls >= 3 ? ["s"] : [],
				crashRequested: false,
				requestCount: 0,
				pendingTimers: 0,
			});
		};
		const r = await runScenario(hostScenario([{ waitFor: { openStreams: 1 } }]), { createAdapter: () => a });
		expect(polls).toBeGreaterThanOrEqual(3);
		expect(r.failures.join("\n")).toMatch(/script exhausted/);
	});
	test("UnsupportedByAdapter from a host-tier adapter that skipUnsupported is a skip", async () => {
		const { UnsupportedByAdapter } = await import("./adapter.js");
		const { a } = stubAdapter({
			navigateBranch: () => Promise.reject(new UnsupportedByAdapter("nope")),
		});
		const r = await runScenario(hostScenario([{ navigateBranch: "x" }]), { createAdapter: () => a });
		expect(r.status).toBe("skip");
	});
});

// ── mutant gate ─────────────────────────────────────────────────────────
import type { FailureLocation } from "./runner.js";
import { formatGate, gateExitCode, parseKillAnnotations, prepareGate, runGate } from "./mutant-gate.js";
import { SPAWN_MUTANT_ENV } from "./adapter.js";

describe("mutant gate", () => {
	const SRC = `id: T1
requirements: [R-X]
when:
  - spawn: { prompt: p }
  # kills M1: first
  - expect: { effects: { count: 0 } }
then:
  # kills M1: second
  - effects: { count: 1 }
  # kills M2: third
  - effects: { count: 2 }
`;
	const scen = (id: string): Scenario => ({ id, requirements: ["R-RST-1"], when: [{ spawn: { prompt: "p" } }], then: [{ effects: { count: 0 } }] });
	const loadedOf = (...ids: string[]) => ids.map((id) => ({ file: `${id}.yaml`, scenario: scen(id), errors: [] }));
	const res = (status: "pass" | "fail", firstFailure?: FailureLocation): ScenarioResult => ({
		id: "x",
		status,
		failures: status === "fail" ? ["boom"] : [],
		durationMs: 0,
		...(firstFailure === undefined ? {} : { firstFailure }),
	});
	const srcFor = (m: string) => () => Promise.resolve(`id: S\\nwhen: []\\nthen:\\n  # kills ${m}: x\\n  - effects: { count: 0 }\\n`.replace(/\\n/g, "\n"));
	const input = (mutants = [{ id: "M1", scenarios: ["A", "B"] }]) => ({ mutants, loaded: loadedOf("A", "B"), readSource: srcFor(mutants[0]?.id ?? "") });
	const at: FailureLocation = { kind: "assertion", phase: "then", index: 0 };
	const siteNames = (sites: { phase: string; index: number }[] | undefined) => sites?.map((x) => `${x.phase}[${String(x.index)}]`);

	test("annotation → next assertion by source line (when-expect and then)", () => {
		const { annotations, errors } = parseKillAnnotations(SRC);
		expect(errors).toEqual([]);
		expect(siteNames(annotations.get("M1"))).toEqual(["when[1]", "then[0]"]);
		expect(siteNames(annotations.get("M2"))).toEqual(["then[1]"]);
	});
	test("annotation before a non-assertion step or at the end is a static error", () => {
		expect(parseKillAnnotations("when:\n  # kills M1: x\n  - spawn: { prompt: p }\nthen:\n  - effects: { count: 0 }\n").errors.join()).toMatch(/non-assertion/);
		expect(parseKillAnnotations("when: []\nthen:\n  - effects: { count: 0 }\n# kills M1: trailing\n").errors.join()).toMatch(/not followed/);
	});
	test("static: <2 killers, unknown killer, missing annotation all fail the gate without running anything", async () => {
		let ran = 0;
		const run = () => {
			ran++;
			return Promise.resolve(res("pass"));
		};
		const one = await runGate({ ...input([{ id: "M1", scenarios: ["A"] }]) }, run);
		expect(one.status).toBe("fail");
		expect(one.staticErrors.join()).toMatch(/at least 2/);
		const unknown = await runGate({ ...input([{ id: "M1", scenarios: ["A", "ZZ"] }]) }, run);
		expect(unknown.staticErrors.join()).toMatch(/ZZ is not a known scenario/);
		const missing = await runGate({ ...input(), readSource: srcFor("M7") }, run);
		expect(missing.staticErrors.join()).toMatch(/no `# kills M1:` annotation/);
		expect(ran).toBe(0);
	});
	test("baseline failure → not yet meaningful, never green; exit code non-zero unless allowed", async () => {
		const r = await runGate(input(), () => Promise.resolve(res("fail", at)));
		expect(r.status).toBe("not-yet-meaningful");
		expect(r.mutants[0]?.verdict).toBe("not-yet-meaningful");
		expect(gateExitCode(r, false)).toBe(2);
		expect(gateExitCode(r, true)).toBe(0);
		expect(formatGate(r)).toMatch(/NOT YET MEANINGFUL/);
	});
	test("failure at the tagged assertion under the mutant → killed (baseline passes)", async () => {
		const seen: (string | null)[] = [];
		const r = await runGate(input(), (_s, m) => {
			seen.push(m);
			return Promise.resolve(m === null ? res("pass") : res("fail", at));
		});
		expect(r.status).toBe("pass");
		expect(r.mutants[0]?.verdict).toBe("killed");
		expect(r.mutants[0]?.killers.map((k) => k.verdict)).toEqual(["killed", "killed"]);
		expect(seen.slice(0, 1)).toEqual([null]);
		expect(gateExitCode(r, false)).toBe(0);
	});
	test("failure at another assertion / capture or DSL error / invariant → accident, not counted", async () => {
		const others: (FailureLocation | undefined)[] = [
			{ kind: "assertion", phase: "then", index: 3 },
			{ kind: "assertion", phase: "when", index: 0 },
			{ kind: "error" },
			{ kind: "invariant" },
			{ kind: "step", phase: "when", index: 0 },
			undefined,
		];
		for (const other of others) {
			const r = await runGate(input(), (_s, m) => Promise.resolve(m === null ? res("pass") : res("fail", other)));
			expect(r.mutants[0]?.verdict, JSON.stringify(other)).toBe("accident-only");
			expect(r.status).toBe("fail");
			expect(gateExitCode(r, true)).toBe(1);
		}
	});
	test("mutant passes → survivor; one proper kill among accidents still kills", async () => {
		const surv = await runGate(input(), () => Promise.resolve(res("pass")));
		expect(surv.mutants[0]?.verdict).toBe("survived");
		expect(surv.status).toBe("fail");
		const mixed = await runGate(input(), (s, m) => Promise.resolve(m === null ? res("pass") : s.id === "A" ? res("fail", at) : res("fail", { kind: "error" })));
		expect(mixed.mutants[0]?.verdict).toBe("killed");
		expect(mixed.mutants[0]?.killers.map((k) => k.verdict)).toEqual(["killed", "accident"]);
	});
	test("a survivor beside a not-yet-meaningful killer is not judged (pre-impl vacuous pass)", async () => {
		const r = await runGate(input(), (s) => Promise.resolve(s.id === "A" ? res("pass") : res("fail", at)));
		expect(r.mutants[0]?.verdict).toBe("not-yet-meaningful");
		// …but the survivor is still printed, so it is visible before P6 completes.
		expect(formatGate(r)).toMatch(/A survived/);
	});
	test("once any mutant is killed, MUTANTS_ALLOW_PREIMPL no longer turns not-yet-meaningful green", async () => {
		const mutants = [
			{ id: "M1", scenarios: ["A", "B"] },
			{ id: "M2", scenarios: ["A", "B"] },
		];
		const src = () => Promise.resolve("when: []\nthen:\n  # kills M1: x\n  # kills M2: y\n  - effects: { count: 0 }\n");
		// B: red baseline. A: passes baseline; M1 killed at the tag, M2 survives (partial killer sets keep it not-yet-meaningful).
		const run = (s: Scenario, m: string | null) =>
			Promise.resolve(s.id === "B" ? res("fail", at) : m === null ? res("pass") : m === "M1" ? res("fail", at) : res("pass"));
		const r = await runGate({ mutants, loaded: loadedOf("A", "B"), readSource: src }, run);
		expect(r.mutants.map((x) => x.verdict)).toEqual(["killed", "not-yet-meaningful"]);
		expect(r.status).toBe("not-yet-meaningful");
		expect(gateExitCode(r, true)).toBe(2);
		expect(formatGate(r)).toMatch(/A survived/);
	});
	test("skip under the mutant, or skipped baseline, is never a kill", async () => {
		const skip: ScenarioResult = { id: "x", status: "skip", failures: [], skipReason: "tier", durationMs: 0 };
		const r1 = await runGate(input(), () => Promise.resolve(skip));
		expect(r1.mutants[0]?.verdict).toBe("not-yet-meaningful");
		expect(gateExitCode(r1, false)).toBe(2);
		const r2 = await runGate(input(), (_s, m) => Promise.resolve(m === null ? res("pass") : skip));
		expect(r2.mutants[0]?.verdict).toBe("not-yet-meaningful");
	});
	test("a kill at the tag of a DIFFERENT mutant is an accident", async () => {
		const src = () => Promise.resolve("when: []\nthen:\n  # kills M1: x\n  - effects: { count: 0 }\n  # kills M2: y\n  - effects: { count: 1 }\n");
		const r = await runGate({ mutants: [{ id: "M1", scenarios: ["A", "B"] }], loaded: loadedOf("A", "B"), readSource: src }, (_s, m) =>
			Promise.resolve(m === null ? res("pass") : res("fail", { kind: "assertion", phase: "then", index: 1 })),
		);
		expect(r.mutants[0]?.verdict).toBe("accident-only");
	});
	test("matrix cases share the file's annotations; static: empty gate, duplicate killers, unmapped tag, malformed id", async () => {
		const mx = ["A[x]", "A[y]"];
		const loaded = mx.map((id) => ({ file: "A.yaml", scenario: scen(id), errors: [] }));
		const ok = await runGate({ mutants: [{ id: "M1", scenarios: mx }], loaded, readSource: srcFor("M1") }, (_s, m) =>
			Promise.resolve(m === null ? res("pass") : res("fail", at)),
		);
		expect(ok.staticErrors).toEqual([]);
		expect(ok.mutants[0]?.killers.map((k) => k.verdict)).toEqual(["killed", "killed"]);
		const run = () => Promise.resolve(res("pass"));
		const empty = await runGate({ mutants: [], loaded: loadedOf("A"), readSource: srcFor("M1") }, run);
		expect(empty.status).toBe("fail");
		expect(empty.staticErrors.join()).toMatch(/no mutants/);
		expect(gateExitCode(empty, true)).toBe(1);
		expect((await runGate({ ...input([{ id: "M1", scenarios: ["A", "A", "B"] }]) }, run)).staticErrors.join()).toMatch(/duplicate killer/);
		const stale = {
			mutants: [
				{ id: "M1", scenarios: ["A", "B"] },
				{ id: "M2", scenarios: ["B", "C"] },
			],
			loaded: loadedOf("A", "B", "C"),
			readSource: (f: string) =>
				Promise.resolve(
					f === "A.yaml"
						? "when: []\nthen:\n  # kills M1: x\n  # kills M2: stale\n  - effects: { count: 0 }\n"
						: "when: []\nthen:\n  # kills M1: x\n  # kills M2: y\n  - effects: { count: 0 }\n",
				),
		};
		expect((await runGate(stale, run)).staticErrors.join()).toMatch(/A\.yaml: `# kills M2:`.*no scenario of this file is mapped to M2/);
		expect((await runGate({ ...input([{ id: "m1", scenarios: ["A", "B"] }]) }, run)).staticErrors.join()).toMatch(/mutant ids must be/);
	});
	test("annotation placement: comments between items, inside multi-line items, trailing, before the block", () => {
		const between = parseKillAnnotations(
			"when:\n  - spawn: { prompt: p }\n  # kills M1: a\n  # unrelated note\n\n  - expect: { effects: { count: 0 } }\nthen:\n# kills M2: col0\n- effects:\n    count: 1\n",
		);
		expect(between.errors).toEqual([]);
		expect(siteNames(between.annotations.get("M1"))).toEqual(["when[1]"]);
		expect(siteNames(between.annotations.get("M2"))).toEqual(["then[0]"]);
	});
	test("annotation placement: inside multi-line items, trailing, outside the block", () => {
		// Inside a multi-line item the "next item" would be the FOLLOWING assertion — a silent mis-attribution.
		expect(parseKillAnnotations("when: []\nthen:\n- ledger:\n    # kills M1: inside\n    events: [started]\n- effects: { count: 0 }\n").errors.join()).toMatch(
			/inside then\[0\]/,
		);
		expect(parseKillAnnotations("when: []\nthen:\n  - effects: { count: 0 }  # kills M1: trailing\n").errors.join()).toMatch(/trailing/);
		// Last `when` item is a step; a tag before `then:` would otherwise silently land on then[0].
		expect(parseKillAnnotations("when:\n  - spawn: { prompt: p }\n# kills M1: misplaced\nthen:\n  - effects: { count: 0 }\n").errors.join()).toMatch(
			/outside the `then:` block/,
		);
		expect(parseKillAnnotations("# kills M1: header\nwhen: []\nthen:\n  - effects: { count: 0 }\n").errors.join()).toMatch(/outside the `then:` block/);
	});
	test("concurrent mutant-managed runs are refused (shared process env)", async () => {
		const sc: Scenario = { id: "C", requirements: ["R-RST-1"], when: [{ mark: "m" }], then: [{ effects: { count: 0 } }] };
		let release: () => void = () => undefined;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const slow = () => stubAdapter({ effects: () => gate.then(() => []) }).a;
		const first = runScenario(sc, { createAdapter: slow, mutant: "M1" });
		await expect(runScenario(sc, { createAdapter: slow, mutant: "M2" })).rejects.toThrow(/not reentrant/);
		release();
		expect((await first).status).toBe("pass");
		expect(process.env[SPAWN_MUTANT_ENV]).toBeUndefined();
	});
	test("first-failure attribution: then-assertion after a when-expect failure, anyOf, invariant, timeout", async () => {
		const count = (n: number) => ({ effects: { count: n } });
		const mk = (when: Step[], then: Assertion[], extra: Partial<Scenario> = {}): Scenario => ({ id: "L", requirements: ["R-RST-1"], when, then, ...extra });
		const run = (sc: Scenario, a = stubAdapter().a) => runScenario(sc, { createAdapter: () => a, mutant: null });
		expect((await run(mk([{ mark: "m" }, { expect: count(3) }], [count(4)]))).firstFailure).toEqual({ kind: "assertion", phase: "when", index: 1 });
		expect((await run(mk([{ mark: "m" }], [count(0), { anyOf: [[count(1)], [count(2)]] }, count(9)]))).firstFailure).toEqual({
			kind: "assertion",
			phase: "then",
			index: 1,
		});
		const exhausted = stubAdapter({
			fake: {
				...stubAdapter().a.fake,
				state: () =>
					Promise.resolve({
						cursors: {},
						defaultCursor: 0,
						outage: { mode: "off" as const },
						openStreams: 0,
						peakInflight: 0,
						exhausted: ["s"],
						crashRequested: false,
						requestCount: 0,
						pendingTimers: 0,
					}),
			},
		}).a;
		expect((await run(mk([{ mark: "m" }], [count(0)]), exhausted)).firstFailure).toEqual({ kind: "invariant" });
		const hang = stubAdapter({ effects: () => new Promise<never>(() => undefined) }).a;
		expect((await run(mk([{ mark: "m" }], [count(0)], { timeoutMs: 50 }), hang)).firstFailure).toEqual({ kind: "error" });
	});

	const envScenario: Scenario = {
		id: "E",
		requirements: ["R-RST-1"],
		when: [{ mark: "m" }],
		then: [{ effects: { count: 0 } }, { effects: { count: 5 } }, { effects: { count: 6 } }],
	};
	test("runScenario reports the first failing location and sets/restores the mutant env", async () => {
		const seenEnv: (string | undefined)[] = [];
		const factory = () =>
			stubAdapter({
				effects: () => {
					seenEnv.push(process.env[SPAWN_MUTANT_ENV]);
					return Promise.resolve([]);
				},
			}).a;
		Reflect.deleteProperty(process.env, SPAWN_MUTANT_ENV);
		const r = await runScenario(envScenario, { createAdapter: factory, mutant: "M7" });
		expect(r.firstFailure, r.failures.join("\n")).toEqual({ kind: "assertion", phase: "then", index: 1 });
		expect(seenEnv.length).toBeGreaterThan(0);
		expect(new Set(seenEnv)).toEqual(new Set(["M7"]));
		expect(process.env[SPAWN_MUTANT_ENV]).toBeUndefined();
	});
	test("runScenario with mutant null or omitted leaves the ambient mutant env in effect", async () => {
		const seenEnv: (string | undefined)[] = [];
		const factory = () =>
			stubAdapter({
				effects: () => {
					seenEnv.push(process.env[SPAWN_MUTANT_ENV]);
					return Promise.resolve([]);
				},
			}).a;
		process.env[SPAWN_MUTANT_ENV] = "M3";
		try {
			seenEnv.length = 0;
			await runScenario(envScenario, { createAdapter: factory, mutant: null });
			expect(new Set(seenEnv)).toEqual(new Set([undefined]));
			expect(process.env[SPAWN_MUTANT_ENV]).toBe("M3");
			seenEnv.length = 0;
			await runScenario(envScenario, { createAdapter: factory });
			expect(new Set(seenEnv)).toEqual(new Set(["M3"]));
		} finally {
			Reflect.deleteProperty(process.env, SPAWN_MUTANT_ENV);
		}
	});
	test("runScenario restores env even when the scenario aborts; abort/DSL errors have kind=error", async () => {
		const sc: Scenario = {
			id: "E2",
			requirements: ["R-RST-1"],
			when: [{ capture: { var: "v", from: "ledger[0].childId" } }],
			then: [{ effects: { count: 0 } }],
		};
		const r = await runScenario(sc, { createAdapter: () => stubAdapter().a, mutant: "M2" });
		expect(r.status).toBe("fail");
		expect(r.firstFailure).toEqual({ kind: "error" });
		expect(process.env[SPAWN_MUTANT_ENV]).toBeUndefined();
	});
	test("real scenario set is statically valid (every mutant ≥2 killers, annotated)", async () => {
		const prep = await prepareGate({ mutants: await loadMutants(), loaded: await loadScenarioDir(SCENARIOS_DIR) });
		expect(prep.errors).toEqual([]);
	});
});
