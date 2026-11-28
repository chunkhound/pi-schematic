// pi-events/v1 conformance reporting.
//
// Reads the Vitest JSON results of the portable fixture corpus on the deterministic lane
// (tests/unit/public-events.test.ts, unit project) and, with --real-host, on the real-host lane
// (tests/e2e/public-events-conformance.test.ts, e2e project), then prints a report that joins the
// per-fixture results with contracts/pi-events/v1/coverage.json: requirement status (passing / partial / pending), every
// fixture that failed or was excluded on a lane, and the named lane exclusions. It exits nonzero
// when a fixture fails, when a requirement marked passing has a failing or unrun fixture on a lane
// it claims, or when a listed fixture does not exist. Unsupported fixtures and partial or pending
// requirements are reported as exclusions, never as passes; the report never claims full v1
// conformance while any exist. A lane whose test file is missing from its results, failed outside
// its fixtures, or has no results file at all is a problem too.
//
// With --results <dir>, it consumes the results the ordinary test runs already wrote (CI and the
// current-Pi compat lane): `<dir>/<project>.json`, written by running a project with
// `vitestResultArgs` (`--reporter=json --outputFile.json=<dir>/<project>.json` beside the usual
// reporters). It runs no test itself then. Without --results it runs each lane's test file on its
// own (standalone, as `npm run test:conformance[:real-host]` does).
//
//   node scripts/conformance-report.mjs [--real-host] [--results <dir>] [--json <path>]

import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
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

/** Join lane results with coverage.json; pure, so tests can feed canned reports. */
export function buildConformanceReport(coverage, fixtureIds, lanes, laneProblems = []) {
	const known = new Set(fixtureIds.values());
	const problems = [...laneProblems];
	const requirements = coverage.requirements.map((requirement) => {
		const missingFixtures = requirement.fixtures.filter((id) => !known.has(id));
		for (const id of missingFixtures) {
			problems.push(`${requirement.id} lists fixture ${id}, which does not exist`);
		}
		const perLane = {};
		for (const [lane, results] of Object.entries(lanes)) {
			if (!requirement.lanes.includes(lane)) {
				continue;
			}
			const statuses = requirement.fixtures.map((id) => [id, results.get(id)?.status ?? "not-run"]);
			const ran = statuses.filter(([, status]) => status === "passed" || status === "failed");
			perLane[lane] = Object.fromEntries(statuses);
			const failed = statuses.filter(([, status]) => status === "failed").map(([id]) => id);
			const notRun = statuses.filter(([, status]) => status === "not-run").map(([id]) => id);
			if (requirement.status === "passing" && notRun.length > 0) {
				problems.push(`${requirement.id} is marked passing but fixtures did not run on ${lane}: ${notRun.join(", ")}`);
			}
			if (requirement.status === "passing" && failed.length > 0) {
				problems.push(`${requirement.id} is marked passing but fails on ${lane}: ${failed.join(", ")}`);
			}
			if (requirement.status === "passing" && requirement.fixtures.length > 0 && ran.length === 0) {
				problems.push(`${requirement.id} is marked passing on ${lane} but none of its fixtures ran there`);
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
	// A lane this script can run that some requirement claims but this run skipped: its claims are unverified.
	const lanesNotRun = Object.keys(CONFORMANCE_LANES).filter(
		(lane) => !Object.hasOwn(lanes, lane) && coverage.requirements.some((requirement) => requirement.lanes.includes(lane)),
	);
	const hasExclusions =
		Object.values(fixtures).some((lane) => lane.excluded.length > 0) ||
		Object.entries(coverage.laneExclusions ?? {}).some(([lane, items]) => lane !== "$comment" && Array.isArray(items) && items.length > 0);
	const fullConformance = problems.length === 0 && summary.partial.length === 0 && summary.pending.length === 0 && lanesNotRun.length === 0 && !hasExclusions;
	return {
		contract: coverage.contract,
		requirements,
		fixtures,
		summary,
		laneExclusions: coverage.laneExclusions ?? {},
		problems,
		lanesNotRun,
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
	lines.push(
		report.fullConformance
			? "Every requirement passes on every lane it claims, apart from the named exclusions above. Not an approved-v1 claim while amendments A1-A6 are pending upstream acceptance on issue #119."
			: "Not a full v1 conformance claim: see the exclusions above. Amendments A1-A6 are pending upstream acceptance on issue #119.",
	);
	return lines.join("\n") + "\n";
}

/** Run `lane`'s test file on its own, writing its results where `--results` would read them. */
function runLane(lane, dir) {
	const { project, file } = CONFORMANCE_LANES[lane];
	const output = resultsPath(dir, lane);
	try {
		runChecked(process.execPath, ["./node_modules/vitest/vitest.mjs", "run", "--project", project, "--reporter=json", `--outputFile.json=${output}`, file], {
			cwd: ROOT,
			capture: true,
		});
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

function argValue(args, flag) {
	const index = args.indexOf(flag);
	if (index === -1) {
		return undefined;
	}
	const value = args[index + 1];
	if (value === undefined || value.startsWith("--")) {
		throw new Error(`${flag} needs a value`);
	}
	return value;
}

async function main() {
	const args = process.argv.slice(2);
	const lanesToReport = ["deterministic", ...(args.includes("--real-host") ? ["real-host"] : [])];
	const jsonPath = argValue(args, "--json");
	const resultsDir = argValue(args, "--results");
	const coverage = JSON.parse(readFileSync(join(CONTRACT_DIR, "coverage.json"), "utf8"));
	const fixtureIds = loadFixtureIds();
	const dir = resultsDir === undefined ? mkdtempSync(join(tmpdir(), "pi-events-conformance-")) : resolve(resultsDir);
	try {
		const lanes = {};
		const laneProblems = [];
		for (const lane of lanesToReport) {
			if (resultsDir === undefined) {
				runLane(lane, dir);
			}
			const { report, problem } = readLane(lane, dir);
			if (report === undefined) {
				lanes[lane] = new Map();
				laneProblems.push(problem);
				continue;
			}
			lanes[lane] = laneResults(report, fixtureIds, lane);
			const suiteProblem = laneSuiteProblem(report, lane);
			if (suiteProblem !== undefined) {
				laneProblems.push(suiteProblem);
			}
		}
		const report = buildConformanceReport(coverage, fixtureIds, lanes, laneProblems);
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
