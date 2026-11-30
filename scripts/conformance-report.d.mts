/** One lane's outcome for one fixture: `excluded` is unsupported there (never a pass). */
export interface LaneResult {
	status: "passed" | "failed" | "excluded";
	failures: string[];
}

/** The subset of contracts/pi-events/v1/coverage.json the report reads. */
export interface ConformanceCoverage {
	contract: string;
	/** Declared lanes by name; a requirement may claim only these, and each must be reportable. */
	lanes?: Record<string, string>;
	requirements: {
		id: string;
		family: string;
		fixtures: string[];
		/** Repository-relative evidence test files of the lane's Vitest project. */
		suites?: string[];
		lanes: string[];
		status: "passing" | "partial" | "pending";
	}[];
	laneExclusions?: Record<string, unknown>;
}

/** One entry of manifest.json's amendment ledger. */
export interface ContractAmendment {
	id: string;
	status: string;
	summary?: string;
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
	/** Amendment IDs the manifest ledger does not mark accepted. */
	pendingAmendments: string[];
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

/** Status of each listed repository-relative test file that ran in a Vitest JSON report. */
export declare function suiteResults(report: unknown, files: readonly string[]): Map<string, "passed" | "failed">;

/** The evidence suites requirements claim on `lane`. */
export declare function claimedSuites(coverage: ConformanceCoverage, lane: string): string[];

/** The amendment IDs of manifest.json's ledger that are not accepted; throws on a malformed ledger. */
export declare function pendingAmendments(amendments: unknown): string[];

/** Join lane results with coverage.json. */
export declare function buildConformanceReport(
	coverage: ConformanceCoverage,
	fixtureIds: Map<string, string>,
	lanes: Record<string, Map<string, LaneResult>>,
	laneProblems?: string[],
	options?: { suites?: Record<string, Map<string, "passed" | "failed">>; amendments?: readonly ContractAmendment[] },
): ConformanceReport;

/** The report's command-line options; throws on an unknown flag or a missing value. */
export declare function parseReportArgs(args: string[]): { realHost: boolean; jsonPath: string | undefined; resultsDir: string | undefined };

/** The human-readable report. */
export declare function formatConformanceReport(report: ConformanceReport): string;
