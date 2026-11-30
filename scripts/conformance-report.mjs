// pi-events/v1 conformance reporting.
//
// Reads the Vitest JSON results of the portable fixture corpus on the deterministic lane
// (tests/unit/public-events.test.ts, unit project) and, with --real-host, on the real-host lane
// (tests/e2e/public-events-conformance.test.ts, e2e project), then prints a report that joins the
// per-fixture results with contracts/pi-events/v1/coverage.json: requirement status (passing / partial / pending), every
// fixture that failed or was excluded on a lane, and the named lane exclusions.
//
// A requirement's evidence is its fixtures and its declared evidence `suites` (repository-relative
// test files of the lane's Vitest project, for checks the fixture grammar cannot express). It exits
// nonzero when a fixture or a declared suite fails, when a requirement marked passing lists no
// evidence at all or has an evidence item that did not run on a lane it claims, when a listed
// fixture does not exist, or when a requirement claims a lane coverage.json does not declare or
// this script cannot report. Unsupported fixtures and partial or pending requirements are reported
// as exclusions, never as passes; the report never claims full v1 conformance while any exist,
// while a claimed lane was not run, or for an empty requirement list. A lane whose test file is
// missing from its results, failed outside its fixtures, or has no results file at all is a
// problem too. The amendment caveat is rendered from manifest.json's amendment ledger.
//
// With --results <dir>, it consumes the results the ordinary test runs already wrote (CI and the
// current-Pi compat lane): `<dir>/<project>.json`, written by running a project with
// `vitestResultArgs` (`--reporter=json --outputFile.json=<dir>/<project>.json` beside the usual
// reporters). It runs no test itself then. Without --results it runs each lane's test file and
// the evidence suites claimed on that lane (standalone, as `npm run test:conformance[:real-host]` does).
//
//   node scripts/conformance-report.mjs [--real-host] [--results <dir>] [--json <path>]

import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { repoRootFromScript, runChecked } from "./compat-process.mjs";

const ROOT = repoRootFromScript(import.meta.url);
const CONTRACT_DIR = join(ROOT, "contracts", "pi-events", "v1");

/** The lanes this script can run, with the Vitest project and test file of each. */
export const CONFORMANCE_LANES = {
	deterministic: { project: "unit", file: "tests/unit/public-events.test.ts" },
	"real-host": { project: "e2e", file: "tests/e2e/public-events-conformance.test.ts" },
};

function listJson(dir) {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		return entry.isDirectory() ? listJson(path) : entry.name.endsWith(".json") ? [path] : [];
	});
}

/** The results directory CI's unit and e2e runs write to, relative to the repository root. */
export const RESULTS_DIR = "test-results/pi-events";

/** The Vitest JSON results file of `lane` under the results directory `dir`. */
export function resultsPath(dir, lane) {
	return join(dir, `${CONFORMANCE_LANES[lane].project}.json`);
}

/**
 * Vitest CLI arguments that keep the usual console output (and GitHub annotations under Actions)
 * and also write the run's JSON results to `outputFile` for the report.
 */
export function vitestResultArgs(outputFile, env = process.env) {
	return ["--reporter=default", ...(env.GITHUB_ACTIONS === "true" ? ["--reporter=github-actions"] : []), "--reporter=json", `--outputFile.json=${outputFile}`];
}

const normalizePath = (path) => path.split("\\").join("/");

/** Whether a Vitest JSON file result is for the repository-relative test file `file`. */
function isLaneFile(result, file) {
	const name = normalizePath(String(result.name ?? ""));
	return name === file || name.endsWith(`/${file}`);
}

/**
 * The problem with `lane`'s test file in a Vitest JSON report, or undefined when it ran and passed:
 * the file did not run at all, or it failed (a fixture, a non-fixture check or the file itself).
 */
export function laneSuiteProblem(report, lane) {
	const { file } = CONFORMANCE_LANES[lane];
	const results = (report.testResults ?? []).filter((result) => isLaneFile(result, file));
	if (results.length === 0) {
		return `${lane} test file ${file} did not run`;
	}
	return results.every((result) => result.status === "passed") ? undefined : `${lane} test suite failed (including non-fixture checks)`;
}

/**
 * The status of each repository-relative test file `files` in a Vitest JSON report: `passed`,
 * `failed`, or absent when the file did not run.
 */
export function suiteResults(report, files) {
	const statuses = new Map();
	for (const file of files) {
		const results = (report.testResults ?? []).filter((result) => isLaneFile(result, file));
		if (results.length > 0) {
			statuses.set(file, results.every((result) => result.status === "passed") ? "passed" : "failed");
		}
	}
	return statuses;
}

/** The evidence suites requirements of `coverage` claim on `lane`. */
export function claimedSuites(coverage, lane) {
	return [...new Set(coverage.requirements.filter((requirement) => requirement.lanes.includes(lane)).flatMap((requirement) => requirement.suites ?? []))];
}

/** The amendment IDs of a manifest amendment ledger that upstream has not accepted. */
export function pendingAmendments(amendments) {
	if (!Array.isArray(amendments) || amendments.some((amendment) => typeof amendment?.id !== "string" || typeof amendment?.status !== "string")) {
		throw new Error("manifest.json amendments must be a list of { id, status }");
	}
	return amendments.filter((amendment) => amendment.status !== "accepted").map((amendment) => amendment.id);
}

/** Fixture ID by fixture file (relative to the contract directory, as the test titles name it). */
export function loadFixtureIds(contractDir = CONTRACT_DIR) {
	const ids = new Map();
	for (const path of listJson(join(contractDir, "fixtures"))) {
		const fixture = JSON.parse(readFileSync(path, "utf8"));
		ids.set(normalizePath(relative(contractDir, path)), fixture.id);
	}
	return ids;
}

const EXCLUDED_SUFFIX = " (excluded on this lane)";

/**
 * Per-fixture lane results from a Vitest JSON report: `passed`, `failed` or `excluded` (a lane's
 * "(excluded on this lane)" test for an unsupported fixture, or a skipped test).
 */
export function laneResults(report, fixtureIds, lane) {
	const results = new Map();
	const files = (report.testResults ?? []).filter((result) => lane === undefined || isLaneFile(result, CONFORMANCE_LANES[lane].file));
	for (const file of files) {
		for (const assertion of file.assertionResults ?? []) {
			// A lane names an excluded fixture "<file> (excluded on this lane)"; that test passing
			// confirms the exclusion is only for another lane's or machine's capability.
			const excludedTitle = assertion.title.endsWith(EXCLUDED_SUFFIX);
			const id = fixtureIds.get(excludedTitle ? assertion.title.slice(0, -EXCLUDED_SUFFIX.length) : assertion.title);
			if (id === undefined) {
				continue;
			}
			const status = assertion.status === "failed" ? "failed" : assertion.status === "passed" && !excludedTitle ? "passed" : "excluded";
			results.set(id, { status, failures: assertion.failureMessages ?? [] });
		}
	}
	return results;
}

/**
 * Join lane results with coverage.json; pure, so tests can feed canned reports. `lanes` holds the
 * per-fixture results of each lane that ran; `options.suites` the evidence suite statuses of those
 * lanes (`suiteResults`); `options.amendments` manifest.json's amendment ledger.
 */
export function buildConformanceReport(coverage, fixtureIds, lanes, laneProblems = [], options = {}) {
	const known = new Set(fixtureIds.values());
	const problems = [...laneProblems];
	const suites = options.suites ?? {};
	// Every declared lane must be one this script reports; a requirement may claim only declared lanes.
	const declaredLanes = Object.keys(coverage.lanes ?? {});
	for (const lane of declaredLanes) {
		if (!Object.hasOwn(CONFORMANCE_LANES, lane)) {
			problems.push(`coverage.json declares lane ${lane}, which this report cannot run or read`);
		}
	}
	const requirements = coverage.requirements.map((requirement) => {
		const missingFixtures = requirement.fixtures.filter((id) => !known.has(id));
		for (const id of missingFixtures) {
			problems.push(`${requirement.id} lists fixture ${id}, which does not exist`);
		}
		for (const lane of requirement.lanes) {
			if (!declaredLanes.includes(lane)) {
				problems.push(`${requirement.id} claims lane ${lane}, which coverage.json does not declare`);
			} else if (!Object.hasOwn(CONFORMANCE_LANES, lane)) {
				problems.push(`${requirement.id} claims lane ${lane}, which this report cannot run or read`);
			}
		}
		const evidenceSuites = requirement.suites ?? [];
		const passing = requirement.status === "passing";
		if (passing && requirement.fixtures.length === 0 && evidenceSuites.length === 0) {
			problems.push(`${requirement.id} is marked passing but lists no fixture and no evidence suite`);
		}
		if (passing && requirement.lanes.length === 0) {
			problems.push(`${requirement.id} is marked passing but claims no lane`);
		}
		const perLane = {};
		for (const [lane, results] of Object.entries(lanes)) {
			if (!requirement.lanes.includes(lane)) {
				continue;
			}
			const statuses = requirement.fixtures.map((id) => [id, results.get(id)?.status ?? "not-run"]);
			const suiteStatuses = evidenceSuites.map((file) => [file, suites[lane]?.get(file) ?? "not-run"]);
			perLane[lane] = Object.fromEntries([...statuses, ...suiteStatuses]);
			const ran = [...statuses, ...suiteStatuses].filter(([, status]) => status === "passed" || status === "failed");
			const failed = statuses.filter(([, status]) => status === "failed").map(([id]) => id);
			const notRun = statuses.filter(([, status]) => status === "not-run").map(([id]) => id);
			const suitesFailed = suiteStatuses.filter(([, status]) => status === "failed").map(([file]) => file);
			const suitesNotRun = suiteStatuses.filter(([, status]) => status === "not-run").map(([file]) => file);
			for (const file of suitesFailed) {
				problems.push(`${requirement.id} evidence suite ${file} fails on ${lane}`);
			}
			if (passing && notRun.length > 0) {
				problems.push(`${requirement.id} is marked passing but fixtures did not run on ${lane}: ${notRun.join(", ")}`);
			}
			if (passing && suitesNotRun.length > 0) {
				problems.push(`${requirement.id} is marked passing but evidence suites did not run on ${lane}: ${suitesNotRun.join(", ")}`);
			}
			if (passing && failed.length > 0) {
				problems.push(`${requirement.id} is marked passing but fails on ${lane}: ${failed.join(", ")}`);
			}
			if (passing && ran.length === 0 && statuses.length + suiteStatuses.length > 0) {
				problems.push(`${requirement.id} is marked passing on ${lane} but none of its fixtures or suites ran there`);
			}
		}
		return { id: requirement.id, family: requirement.family, status: requirement.status, lanes: requirement.lanes, perLane };
	});
	const fixtures = {};
	for (const [lane, results] of Object.entries(lanes)) {
		const failed = [...results].filter(([, result]) => result.status === "failed").map(([id]) => id);
		const excluded = [...results].filter(([, result]) => result.status === "excluded").map(([id]) => id);
		const passed = [...results].filter(([, result]) => result.status === "passed").map(([id]) => id);
		for (const id of failed) {
			problems.push(`fixture ${id} fails on ${lane}`);
		}
		fixtures[lane] = { passed: passed.length, failed, excluded };
	}
	const byStatus = (status) => requirements.filter((requirement) => requirement.status === status).map((requirement) => requirement.id);
	const summary = { passing: byStatus("passing"), partial: byStatus("partial"), pending: byStatus("pending") };
	// A reportable lane some requirement claims but this run skipped: its claims are unverified.
	const lanesNotRun = Object.keys(CONFORMANCE_LANES).filter(
		(lane) => !Object.hasOwn(lanes, lane) && coverage.requirements.some((requirement) => requirement.lanes.includes(lane)),
	);
	const hasExclusions =
		Object.values(fixtures).some((lane) => lane.excluded.length > 0) ||
		Object.entries(coverage.laneExclusions ?? {}).some(([lane, items]) => lane !== "$comment" && Array.isArray(items) && items.length > 0);
	const fullConformance =
		problems.length === 0 &&
		requirements.length > 0 &&
		summary.partial.length === 0 &&
		summary.pending.length === 0 &&
		lanesNotRun.length === 0 &&
		!hasExclusions;
	return {
		contract: coverage.contract,
		requirements,
		fixtures,
		summary,
		laneExclusions: coverage.laneExclusions ?? {},
		problems,
		lanesNotRun,
		pendingAmendments: pendingAmendments(options.amendments ?? []),
		fullConformance,
	};
}

/** The human-readable report. */
export function formatConformanceReport(report) {
	const lines = [`pi-events conformance report (${report.contract})`, ""];
	for (const [lane, result] of Object.entries(report.fixtures)) {
		lines.push(
			`Lane ${lane}: ${result.passed} fixtures passed, ${result.failed.length} failed, ${result.excluded.length} excluded (unsupported on this lane or machine)`,
		);
		if (result.failed.length > 0) {
			lines.push(`  failed: ${result.failed.join(", ")}`);
		}
		if (result.excluded.length > 0) {
			lines.push(`  excluded: ${result.excluded.join(", ")}`);
		}
	}
	lines.push("");
	lines.push(`Requirements: ${report.summary.passing.length} passing, ${report.summary.partial.length} partial, ${report.summary.pending.length} pending`);
	lines.push(`  partial (exclusion, not a pass): ${report.summary.partial.join(", ") || "none"}`);
	lines.push(`  pending (not implemented, not claimed): ${report.summary.pending.join(", ") || "none"}`);
	const exclusions = Object.entries(report.laneExclusions).filter(([key]) => key !== "$comment");
	if (exclusions.length > 0) {
		lines.push("", "Named lane exclusions (coverage.json laneExclusions):");
		for (const [lane, items] of exclusions) {
			for (const item of items) {
				lines.push(`  [${lane}] ${item.what}: ${item.why}`);
			}
		}
	}
	if (report.lanesNotRun.length > 0) {
		lines.push("", `Lanes not run (their requirement claims are unverified here): ${report.lanesNotRun.join(", ")}`);
	}
	lines.push("");
	if (report.problems.length > 0) {
		lines.push("Problems:", ...report.problems.map((problem) => `  ${problem}`));
	}
	const pending = report.pendingAmendments;
	const caveat =
		pending.length === 0 ? "No amendment is pending upstream acceptance." : `Amendments ${pending.join(", ")} are pending upstream acceptance on issue #119.`;
	lines.push(
		report.fullConformance
			? `Every requirement passes on every lane it claims. ${pending.length === 0 ? caveat : `Not an approved-v1 claim: ${caveat}`}`
			: `Not a full v1 conformance claim: see the exclusions and problems above. ${caveat}`,
	);
	return lines.join("\n") + "\n";
}

/** Run `lane`'s test file and `suites` on their own, writing the results where `--results` would read them. */
function runLane(lane, dir, suites) {
	const { project, file } = CONFORMANCE_LANES[lane];
	const output = resultsPath(dir, lane);
	try {
		runChecked(
			process.execPath,
			["./node_modules/vitest/vitest.mjs", "run", "--project", project, "--reporter=json", `--outputFile.json=${output}`, ...new Set([file, ...suites])],
			{
				cwd: ROOT,
				capture: true,
			},
		);
	} catch (error) {
		// A failing fixture fails the run; the report below names it. A run with no results is fatal.
		try {
			readFileSync(output, "utf8");
		} catch {
			throw error;
		}
	}
}

/** The lane's Vitest JSON results under `dir`, or a problem naming the missing or unreadable file. */
function readLane(lane, dir) {
	const path = resultsPath(dir, lane);
	try {
		return { report: JSON.parse(readFileSync(path, "utf8")) };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return { problem: `${lane} results ${path} are missing or unreadable (${reason})` };
	}
}

/** The report's command-line options; an unknown flag or a missing value throws. */
export function parseReportArgs(args) {
	const { values } = parseArgs({
		args,
		options: { "real-host": { type: "boolean" }, json: { type: "string" }, results: { type: "string" } },
		strict: true,
		allowPositionals: false,
	});
	return { realHost: values["real-host"] === true, jsonPath: values.json, resultsDir: values.results };
}

async function main() {
	const { realHost, jsonPath, resultsDir } = parseReportArgs(process.argv.slice(2));
	const lanesToReport = ["deterministic", ...(realHost ? ["real-host"] : [])];
	const coverage = JSON.parse(readFileSync(join(CONTRACT_DIR, "coverage.json"), "utf8"));
	const manifest = JSON.parse(readFileSync(join(CONTRACT_DIR, "manifest.json"), "utf8"));
	const fixtureIds = loadFixtureIds();
	const dir = resultsDir === undefined ? mkdtempSync(join(tmpdir(), "pi-events-conformance-")) : resolve(resultsDir);
	try {
		const lanes = {};
		const suites = {};
		const laneProblems = [];
		for (const lane of lanesToReport) {
			const claimed = claimedSuites(coverage, lane);
			if (resultsDir === undefined) {
				runLane(lane, dir, claimed);
			}
			const { report, problem } = readLane(lane, dir);
			if (report === undefined) {
				lanes[lane] = new Map();
				suites[lane] = new Map();
				laneProblems.push(problem);
				continue;
			}
			lanes[lane] = laneResults(report, fixtureIds, lane);
			suites[lane] = suiteResults(report, claimed);
			const suiteProblem = laneSuiteProblem(report, lane);
			if (suiteProblem !== undefined) {
				laneProblems.push(suiteProblem);
			}
		}
		const report = buildConformanceReport(coverage, fixtureIds, lanes, laneProblems, { suites, amendments: manifest.amendments });
		process.stdout.write(formatConformanceReport(report));
		if (jsonPath !== undefined) {
			writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
		}
		if (report.problems.length > 0) {
			process.exitCode = 1;
		}
	} finally {
		if (resultsDir === undefined) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	await main();
}
