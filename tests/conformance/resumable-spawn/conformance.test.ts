import { describe, expect, test } from "vitest";
import {
	adapterForMode,
	checkRequirementCoverage,
	formatCoverage,
	formatResults,
	loadRequirements,
	loadScenarioDir,
	runScenario,
	SCENARIOS_DIR,
} from "./runner.js";

const loaded = await loadScenarioDir(SCENARIOS_DIR);
const scenarios = loaded.flatMap((item) => (item.scenario ? [item.scenario] : []));
const adapters = await adapterForMode();
const runnable = scenarios.filter((scenario) => !adapters.skipped(scenario));
const skipped = scenarios.filter(adapters.skipped);

describe(`resumable-spawn conformance (${adapters.mode})`, () => {
	test("scenario declarations statically cover every requirement", async () => {
		expect(loaded.filter((item) => !item.scenario).map((item) => item.errors)).toEqual([]);
		const report = checkRequirementCoverage(scenarios, await loadRequirements());
		// Deliberately static: implementation conformance becomes meaningful only after P6.
		expect(report.ok, formatCoverage(report)).toBe(true);
	});
	test.for(runnable.filter((scenario) => !adapters.runsOnHost(scenario)))("$id", { timeout: 30_000 }, async (scenario) => {
		// mutant: null — a stray PI_SCHEMATIC_SPAWN_MUTANT in the shell must never alter conformance (use `npm run test:mutants`).
		const result = await runScenario(scenario, { mutant: null });
		expect(result.status, formatResults([result])).toBe("pass");
	});
	test.for(runnable.filter(adapters.runsOnHost))("$id", { timeout: 120_000 }, async (scenario) => {
		const result = await runScenario(scenario, { mutant: null, createAdapter: adapters.factoryFor(scenario) });
		expect(result.status, formatResults([result])).toBe("pass");
	});
	test.skipIf(skipped.length > 0).for(skipped)("$id", async (scenario) => {
		const result = await runScenario(scenario, { mutant: null });
		expect(result.status, formatResults([result])).toBe("pass");
	});
});
