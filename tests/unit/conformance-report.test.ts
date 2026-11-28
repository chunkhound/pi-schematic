// The pi-events conformance report (scripts/conformance-report.mjs) on canned lane results: it
// never counts an excluded fixture as a pass, flags requirements marked passing whose fixtures
// fail or never ran on a lane they claim, and names partial/pending requirements. CI and the
// current-Pi compat lane feed it the JSON results of their ordinary unit and e2e runs.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
	buildConformanceReport,
	CONFORMANCE_LANES,
	formatConformanceReport,
	laneResults,
	laneSuiteProblem,
	loadFixtureIds,
	RESULTS_DIR,
	resultsPath,
	vitestResultArgs,
	type ConformanceCoverage,
	type LaneResult,
} from "../../scripts/conformance-report.mjs";
import { REPO_ROOT } from "../paths.js";

const coverage: ConformanceCoverage = {
	contract: "pi-events/v1",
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
	const both = buildConformanceReport(passingOnly, ids, {
		deterministic: new Map([["F-1", result("passed")]]),
		"real-host": new Map([
			["F-1", result("passed")],
			["F-2", result("passed")],
		]),
	});
	expect([both.problems, both.lanesNotRun, both.fullConformance]).toStrictEqual([[], [], true]);
	expect(formatConformanceReport(both)).toContain("Not an approved-v1 claim while amendments A1-A6 are pending");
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
		"B is marked passing on real-host but none of its fixtures ran there",
		"E lists fixture F-9, which does not exist",
		"fixture F-1 fails on deterministic",
	]);
});

test("an unrun fixture cannot hide behind another passing fixture of its requirement", () => {
	const report = buildConformanceReport(
		{ contract: "pi-events/v1", requirements: [{ id: "A", family: "common", fixtures: ["F-1", "F-2"], lanes: ["deterministic"], status: "passing" }] },
		ids,
		{ deterministic: new Map([["F-1", result("passed")]]) },
	);
	expect(report.problems).toStrictEqual(["A is marked passing but fixtures did not run on deterministic: F-2"]);
	expect(report.fullConformance).toBe(false);
});

test("named and unsupported exclusions forbid a full conformance claim", () => {
	const passing: ConformanceCoverage = {
		contract: "pi-events/v1",
		requirements: [{ id: "A", family: "common", fixtures: ["F-1"], lanes: ["deterministic"], status: "passing" }],
	};
	const lanes = { deterministic: new Map([["F-1", result("passed")]]) };
	const named = buildConformanceReport({ ...passing, laneExclusions: { "real-host": [{ what: "missing", why: "unsupported" }] } }, ids, lanes);
	expect([named.problems, named.fullConformance]).toStrictEqual([[], false]);
	const unsupported = buildConformanceReport(passing, ids, { deterministic: new Map([...lanes.deterministic, ["F-2", result("excluded")]]) });
	expect([unsupported.problems, unsupported.fullConformance]).toStrictEqual([[], false]);
});

test("a failed non-fixture suite check cannot be masked by passing fixture results", () => {
	const report = buildConformanceReport({ contract: "pi-events/v1", requirements: [] }, ids, { deterministic: new Map([["F-1", result("passed")]]) }, [
		"deterministic test suite failed (including non-fixture checks)",
	]);
	expect(report.problems).toStrictEqual(["deterministic test suite failed (including non-fixture checks)"]);
	expect(report.fullConformance).toBe(false);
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
	// The unit and e2e runs write the results the report reads, and the report never re-runs them.
	for (const lane of ["deterministic", "real-host"] as const) {
		expect(workflow, lane).toContain(`--reporter=json --outputFile.json=${resultsPath(RESULTS_DIR, lane).split("\\").join("/")}`);
	}
	expect(workflow).toContain(`node scripts/conformance-report.mjs --real-host --results ${RESULTS_DIR} `);
	expect(workflow).not.toContain("npm run test:conformance");
});
