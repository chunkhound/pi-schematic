/** One lane's outcome for one fixture: `excluded` is unsupported there (never a pass). */
export interface LaneResult {
	status: "passed" | "failed" | "excluded";
	failures: string[];
}

/** The subset of contracts/pi-events/v1/coverage.json the report reads. */
export interface ConformanceCoverage {
	contract: string;
	requirements: { id: string; family: string; fixtures: string[]; lanes: string[]; status: "passing" | "partial" | "pending" }[];
	laneExclusions?: Record<string, unknown>;
}

export interface ConformanceReport {
	contract: string;
	requirements: { id: string; family: string; status: string; lanes: string[]; perLane: Record<string, Record<string, string>> }[];
	fixtures: Record<string, { passed: number; failed: string[]; excluded: string[] }>;
	summary: { passing: string[]; partial: string[]; pending: string[] };
	laneExclusions: Record<string, unknown>;
	problems: string[];
	/** Runnable lanes some requirement claims that this run did not run. */
	lanesNotRun: string[];
	/** No problem, partial/pending requirement or exclusion, and every claimed runnable lane ran. */
	fullConformance: boolean;
}

/** The lanes the script runs, with each one's Vitest project and test file. */
export declare const CONFORMANCE_LANES: Record<"deterministic" | "real-host", { project: string; file: string }>;

/** The results directory CI's unit and e2e runs write to, relative to the repository root. */
export declare const RESULTS_DIR: string;

/** The Vitest JSON results file of `lane` under the results directory `dir`. */
export declare function resultsPath(dir: string, lane: "deterministic" | "real-host"): string;

/** Vitest CLI arguments that keep the usual reporters and also write JSON results to `outputFile`. */
export declare function vitestResultArgs(outputFile: string, env?: NodeJS.ProcessEnv): string[];

/** The problem with the lane's test file in a Vitest JSON report (did not run, or failed), or undefined. */
export declare function laneSuiteProblem(report: unknown, lane: "deterministic" | "real-host"): string | undefined;

/** Fixture ID by fixture file, relative to the contract directory. */
export declare function loadFixtureIds(contractDir?: string): Map<string, string>;

/** Per-fixture results from a Vitest JSON report, restricted to the lane's test file when `lane` is given. */
export declare function laneResults(report: unknown, fixtureIds: Map<string, string>, lane?: "deterministic" | "real-host"): Map<string, LaneResult>;

/** Join lane results with coverage.json. */
export declare function buildConformanceReport(
	coverage: ConformanceCoverage,
	fixtureIds: Map<string, string>,
	lanes: Record<string, Map<string, LaneResult>>,
	laneProblems?: string[],
): ConformanceReport;

/** The human-readable report. */
export declare function formatConformanceReport(report: ConformanceReport): string;
