// The pi-events conformance report (scripts/conformance-report.mjs) on canned lane results: it
// never counts an excluded fixture as a pass, flags requirements marked passing whose fixtures
// fail or never ran on a lane they claim, and names partial/pending requirements. CI and the
// current-Pi compat lane feed it the JSON results of their ordinary unit and e2e runs.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
	buildConformanceReport,
	claimedSuites,
	CONFORMANCE_LANES,
	formatConformanceReport,
	laneResults,
	laneSuiteProblem,
	loadFixtureIds,
	parseReportArgs,
	pendingAmendments,
	RESULTS_DIR,
	resultsPath,
	suiteResults,
	vitestResultArgs,
	type ConformanceCoverage,
	type LaneResult,
} from "../../scripts/conformance-report.mjs";
import { REPO_ROOT } from "../paths.js";

const LANES = { deterministic: "in-process", "real-host": "real pi CLI" };
const coverage: ConformanceCoverage = {
	contract: "pi-events/v1",
	lanes: LANES,
	requirements: [
		{ id: "A", family: "common", fixtures: ["F-1"], lanes: ["deterministic", "real-host"], status: "passing" },
		{ id: "B", family: "common", fixtures: ["F-2"], lanes: ["real-host"], status: "passing" },
		{ id: "C", family: "common", fixtures: [], lanes: [], status: "pending" },
		{ id: "D", family: "common", fixtures: ["F-3"], lanes: ["deterministic"], status: "partial" },
	],
};
const ids = new Map([
	["fixtures/common/f-1.json", "F-1"],
	["fixtures/common/f-2.json", "F-2"],
	["fixtures/common/f-3.json", "F-3"],
]);
const result = (status: LaneResult["status"]): LaneResult => ({ status, failures: [] });

test("a clean run reports no problem but never claims full conformance while requirements are partial or pending", () => {
	const report = buildConformanceReport(coverage, ids, {
		deterministic: new Map([
			["F-1", result("passed")],
			["F-2", result("excluded")],
			["F-3", result("passed")],
		]),
		"real-host": new Map([
			["F-1", result("passed")],
			["F-2", result("passed")],
		]),
	});
	expect(report.problems).toStrictEqual([]);
	expect(report.summary).toStrictEqual({ passing: ["A", "B"], partial: ["D"], pending: ["C"] });
	expect(report.fullConformance).toBe(false);
	expect(report.fixtures.deterministic).toStrictEqual({ passed: 2, failed: [], excluded: ["F-2"] });
	expect(formatConformanceReport(report)).toContain("Not a full v1 conformance claim");
});

test("all requirements passing on the deterministic lane alone is not full conformance while a claimed lane did not run", () => {
	const passingOnly: ConformanceCoverage = { ...coverage, requirements: coverage.requirements.filter((requirement) => requirement.status === "passing") };
	const deterministicOnly = buildConformanceReport(passingOnly, ids, { deterministic: new Map([["F-1", result("passed")]]) });
	expect([deterministicOnly.lanesNotRun, deterministicOnly.fullConformance]).toStrictEqual([["real-host"], false]);
	expect(formatConformanceReport(deterministicOnly)).toContain("Lanes not run (their requirement claims are unverified here): real-host");
	const bothLanes = {
		deterministic: new Map([["F-1", result("passed")]]),
		"real-host": new Map([
			["F-1", result("passed")],
			["F-2", result("passed")],
		]),
	};
	const both = buildConformanceReport(passingOnly, ids, bothLanes);
	expect([both.problems, both.lanesNotRun, both.fullConformance]).toStrictEqual([[], [], true]);
	expect(formatConformanceReport(both)).toContain("Every requirement passes on every lane it claims. No amendment is pending upstream acceptance.");
});

test("the amendment caveat names exactly the amendments the ledger does not mark accepted", () => {
	const passingOnly: ConformanceCoverage = { ...coverage, requirements: coverage.requirements.filter((requirement) => requirement.status === "passing") };
	const amended = buildConformanceReport(
		passingOnly,
		ids,
		{
			deterministic: new Map([["F-1", result("passed")]]),
			"real-host": new Map([
				["F-1", result("passed")],
				["F-2", result("passed")],
			]),
		},
		[],
		{
			amendments: [
				{ id: "A1", status: "pending-upstream" },
				{ id: "A2", status: "accepted" },
				{ id: "A3", status: "pending-upstream" },
			],
		},
	);
	expect([amended.fullConformance, amended.pendingAmendments]).toStrictEqual([true, ["A1", "A3"]]);
	expect(formatConformanceReport(amended)).toContain("Not an approved-v1 claim: Amendments A1, A3 are pending upstream acceptance on issue #119.");
});

test("a failing fixture, a passing requirement that never ran on a claimed lane and an unknown fixture are problems", () => {
	const report = buildConformanceReport(
		{ ...coverage, requirements: [...coverage.requirements, { id: "E", family: "common", fixtures: ["F-9"], lanes: [], status: "partial" }] },
		ids,
		{
			deterministic: new Map([
				["F-1", result("failed")],
				["F-3", result("passed")],
			]),
			"real-host": new Map([
				["F-1", result("passed")],
				["F-2", result("excluded")],
			]),
		},
	);
	expect(report.problems).toStrictEqual([
		"A is marked passing but fails on deterministic: F-1",
		"B is marked passing on real-host but none of its fixtures or suites ran there",
		"E lists fixture F-9, which does not exist",
		"fixture F-1 fails on deterministic",
	]);
});

test("an unrun fixture cannot hide behind another passing fixture of its requirement", () => {
	const report = buildConformanceReport(
		{
			contract: "pi-events/v1",
			lanes: LANES,
			requirements: [{ id: "A", family: "common", fixtures: ["F-1", "F-2"], lanes: ["deterministic"], status: "passing" }],
		},
		ids,
		{ deterministic: new Map([["F-1", result("passed")]]) },
	);
	expect(report.problems).toStrictEqual(["A is marked passing but fixtures did not run on deterministic: F-2"]);
	expect(report.fullConformance).toBe(false);
});

test("named and unsupported exclusions forbid a full conformance claim", () => {
	const passing: ConformanceCoverage = {
		contract: "pi-events/v1",
		lanes: LANES,
		requirements: [{ id: "A", family: "common", fixtures: ["F-1"], lanes: ["deterministic"], status: "passing" }],
	};
	const lanes = { deterministic: new Map([["F-1", result("passed")]]) };
	const named = buildConformanceReport({ ...passing, laneExclusions: { "real-host": [{ what: "missing", why: "unsupported" }] } }, ids, lanes);
	expect([named.problems, named.fullConformance]).toStrictEqual([[], false]);
	const unsupported = buildConformanceReport(passing, ids, { deterministic: new Map([...lanes.deterministic, ["F-2", result("excluded")]]) });
	expect([unsupported.problems, unsupported.fullConformance]).toStrictEqual([[], false]);
});

test("a failed non-fixture suite check cannot be masked by passing fixture results", () => {
	const report = buildConformanceReport(
		{ contract: "pi-events/v1", lanes: LANES, requirements: [] },
		ids,
		{ deterministic: new Map([["F-1", result("passed")]]) },
		["deterministic test suite failed (including non-fixture checks)"],
	);
	expect(report.problems).toStrictEqual(["deterministic test suite failed (including non-fixture checks)"]);
	expect(report.fullConformance).toBe(false);
});

// Review #1: each of these once yielded fullConformance true with no evidence at all.
describe("a passing claim needs evidence that ran on every lane it claims", () => {
	const lanes = { deterministic: new Map([["F-1", result("passed")]]), "real-host": new Map([["F-1", result("passed")]]) };
	const only = (requirement: ConformanceCoverage["requirements"][number], declared: Record<string, string> = LANES): ConformanceCoverage => ({
		contract: "pi-events/v1",
		lanes: declared,
		requirements: [requirement],
	});

	test("a passing requirement that lists no fixture and no suite is a problem", () => {
		const report = buildConformanceReport(only({ id: "A", family: "common", fixtures: [], lanes: ["deterministic"], status: "passing" }), ids, lanes);
		expect([report.problems, report.fullConformance]).toStrictEqual([["A is marked passing but lists no fixture and no evidence suite"], false]);
	});

	test("a lane coverage.json declares but the report cannot obtain, or one it does not declare, is a problem", () => {
		const unreportable = buildConformanceReport(
			only({ id: "A", family: "common", fixtures: ["F-1"], lanes: ["oracle-unit"], status: "passing" }, { ...LANES, "oracle-unit": "canned traces" }),
			ids,
			lanes,
		);
		expect([unreportable.problems, unreportable.fullConformance]).toStrictEqual([
			["coverage.json declares lane oracle-unit, which this report cannot run or read", "A claims lane oracle-unit, which this report cannot run or read"],
			false,
		]);
		const undeclared = buildConformanceReport(only({ id: "A", family: "common", fixtures: ["F-1"], lanes: ["real-hots"], status: "passing" }), ids, lanes);
		expect([undeclared.problems, undeclared.fullConformance]).toStrictEqual([["A claims lane real-hots, which coverage.json does not declare"], false]);
		const noLane = buildConformanceReport(only({ id: "A", family: "common", fixtures: ["F-1"], lanes: [], status: "passing" }), ids, lanes);
		expect([noLane.problems, noLane.fullConformance]).toStrictEqual([["A is marked passing but claims no lane"], false]);
	});

	test("an empty requirement list is never full conformance", () => {
		const report = buildConformanceReport({ contract: "pi-events/v1", lanes: LANES, requirements: [] }, ids, lanes);
		expect([report.problems, report.fullConformance]).toStrictEqual([[], false]);
	});

	test("a declared evidence suite must run and pass on every claimed lane", () => {
		const requirement = () => ({
			id: "A",
			family: "common",
			fixtures: [],
			suites: ["tests/e2e/bus.test.ts"],
			lanes: ["real-host"],
			status: "passing" as const,
		});
		const ran = buildConformanceReport(only(requirement()), ids, lanes, [], {
			suites: { "real-host": new Map([["tests/e2e/bus.test.ts", "passed"]]) },
		});
		expect([ran.problems, ran.fullConformance, ran.requirements[0]?.perLane]).toStrictEqual([[], true, { "real-host": { "tests/e2e/bus.test.ts": "passed" } }]);
		const failed = buildConformanceReport(only(requirement()), ids, lanes, [], {
			suites: { "real-host": new Map([["tests/e2e/bus.test.ts", "failed"]]) },
		});
		expect(failed.problems).toStrictEqual(["A evidence suite tests/e2e/bus.test.ts fails on real-host"]);
		const notRun = buildConformanceReport(only(requirement()), ids, lanes, [], {
			suites: {},
		});
		expect(notRun.problems).toStrictEqual([
			"A is marked passing but evidence suites did not run on real-host: tests/e2e/bus.test.ts",
			"A is marked passing on real-host but none of its fixtures or suites ran there",
		]);
	});

	test("suite results come from the Vitest file results, and claimed suites are collected per lane", () => {
		const report = {
			testResults: [
				{ name: "/repo/tests/e2e/bus.test.ts", status: "passed", assertionResults: [] },
				{ name: "/repo/tests/e2e/exit.test.ts", status: "failed", assertionResults: [] },
			],
		};
		expect([...suiteResults(report, ["tests/e2e/bus.test.ts", "tests/e2e/exit.test.ts", "tests/e2e/missing.test.ts"])]).toStrictEqual([
			["tests/e2e/bus.test.ts", "passed"],
			["tests/e2e/exit.test.ts", "failed"],
		]);
		const claims: ConformanceCoverage = {
			contract: "pi-events/v1",
			lanes: LANES,
			requirements: [
				{ id: "A", family: "common", fixtures: [], suites: ["tests/e2e/bus.test.ts"], lanes: ["real-host"], status: "partial" },
				{ id: "B", family: "common", fixtures: [], suites: ["tests/unit/x.test.ts", "tests/e2e/bus.test.ts"], lanes: ["deterministic"], status: "partial" },
			],
		};
		expect([claimedSuites(claims, "real-host"), claimedSuites(claims, "deterministic")]).toStrictEqual([
			["tests/e2e/bus.test.ts"],
			["tests/unit/x.test.ts", "tests/e2e/bus.test.ts"],
		]);
	});
});

test("the amendment caveat comes from the manifest ledger, which must be well formed", () => {
	const manifest: unknown = JSON.parse(readFileSync(join(REPO_ROOT, "contracts", "pi-events", "v1", "manifest.json"), "utf8"));
	const ledger = typeof manifest === "object" && manifest !== null && "amendments" in manifest ? manifest.amendments : undefined;
	expect(pendingAmendments(ledger)).toStrictEqual(["A1", "A2", "A3", "A4", "A5", "A6"]);
	expect(() => pendingAmendments([{ id: "A1" }])).toThrow("manifest.json amendments must be a list of { id, status }");
	expect(() => pendingAmendments(undefined)).toThrow("manifest.json amendments must be a list of { id, status }");
});

test("unknown report flags and flags missing their value are rejected", () => {
	expect(parseReportArgs(["--real-host", "--results", "out", "--json", "r.json"])).toStrictEqual({ realHost: true, resultsDir: "out", jsonPath: "r.json" });
	expect(parseReportArgs([])).toStrictEqual({ realHost: false, resultsDir: undefined, jsonPath: undefined });
	expect(() => parseReportArgs(["--real-hots"])).toThrow(/Unknown option '--real-hots'/);
	expect(() => parseReportArgs(["--results"])).toThrow(/argument missing/);
	expect(() => parseReportArgs(["extra"])).toThrow(/Unexpected argument 'extra'/);
});

test("Vitest results map to fixtures by title; an excluded-on-this-lane test is an exclusion", () => {
	const report = {
		testResults: [
			{
				name: "/repo/tests/unit/public-events.test.ts",
				status: "failed",
				assertionResults: [
					{ title: "fixtures/common/f-1.json", status: "passed" },
					{ title: "fixtures/common/f-2.json (excluded on this lane)", status: "passed" },
					{ title: "fixtures/common/f-3.json", status: "failed", failureMessages: ["boom"] },
					{ title: "an unrelated test", status: "passed" },
				],
			},
		],
	};
	expect([...laneResults(report, ids)]).toStrictEqual([
		["F-1", { status: "passed", failures: [] }],
		["F-2", { status: "excluded", failures: [] }],
		["F-3", { status: "failed", failures: ["boom"] }],
	]);
	expect([...laneResults(report, ids, "deterministic")]).toHaveLength(3);
	expect([...laneResults(report, ids, "real-host")], "another lane's file is not this lane's result").toStrictEqual([]);
});

test("a lane's test file that failed, did not run or ran in another file's place is a suite problem", () => {
	const file = (name: string, status: string) => ({ name, status, assertionResults: [] });
	expect(laneSuiteProblem({ testResults: [file("/repo/tests/unit/public-events.test.ts", "passed")] }, "deterministic")).toBeUndefined();
	expect(laneSuiteProblem({ testResults: [file("D:\\repo\\tests\\unit\\public-events.test.ts", "passed")] }, "deterministic")).toBeUndefined();
	expect(laneSuiteProblem({ testResults: [file("/repo/tests/unit/public-events.test.ts", "failed")] }, "deterministic")).toBe(
		"deterministic test suite failed (including non-fixture checks)",
	);
	expect(laneSuiteProblem({ testResults: [file("/repo/tests/unit/other.test.ts", "passed")] }, "deterministic")).toBe(
		"deterministic test file tests/unit/public-events.test.ts did not run",
	);
	expect(laneSuiteProblem({}, "real-host")).toBe("real-host test file tests/e2e/public-events-conformance.test.ts did not run");
});

test("result runs keep the usual reporters, add GitHub annotations only under Actions, and write JSON per project", () => {
	expect(vitestResultArgs("out/unit.json", {})).toStrictEqual(["--reporter=default", "--reporter=json", "--outputFile.json=out/unit.json"]);
	expect(vitestResultArgs("out/unit.json", { GITHUB_ACTIONS: "true" })).toContain("--reporter=github-actions");
	expect([resultsPath("out", "deterministic"), resultsPath("out", "real-host")].map((path) => path.split("\\").join("/"))).toStrictEqual([
		"out/unit.json",
		"out/e2e.json",
	]);
});

test("every lane test file exists, every coverage fixture exists and the CI workflow reports its own test runs", () => {
	for (const { file } of Object.values(CONFORMANCE_LANES)) {
		expect(() => readFileSync(join(REPO_ROOT, file), "utf8"), file).not.toThrow();
	}
	const known = new Set(loadFixtureIds().values());
	const coverageJson: unknown = JSON.parse(readFileSync(join(REPO_ROOT, "contracts", "pi-events", "v1", "coverage.json"), "utf8"));
	const listed = JSON.stringify(coverageJson).match(/"[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-[0-9]{3}"/g) ?? [];
	expect(listed.map((id) => id.slice(1, -1)).filter((id) => !known.has(id))).toStrictEqual([]);
	const workflow = readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
	// The unit and e2e runs write the results the report reads with exactly the arguments
	// vitestResultArgs builds under Actions, and the report never re-runs them.
	const args = (lane: "deterministic" | "real-host") =>
		vitestResultArgs(resultsPath(RESULTS_DIR, lane).split("\\").join("/"), { GITHUB_ACTIONS: "true" }).join(" ");
	const runLines = workflow.split("\n").filter((line) => /^\s*run: npm (test|run test:coverage|run test:e2e)\b/.test(line));
	expect(runLines.map((line) => line.trim())).toStrictEqual([
		`run: npm test -- ${args("deterministic")}`,
		`run: npm run test:coverage -- ${args("deterministic")}`,
		`run: npm run test:e2e -- ${args("real-host")}`,
	]);
	expect(workflow).toContain(`node scripts/conformance-report.mjs --real-host --results ${RESULTS_DIR} `);
	expect(workflow).not.toContain("npm run test:conformance");
});
