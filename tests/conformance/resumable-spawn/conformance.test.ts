import { describe, expect, test } from "vitest";
import { checkRequirementCoverage, formatCoverage, formatResults, loadRequirements, loadScenarioDir, runScenario, SCENARIOS_DIR } from "./runner.js";

const loaded = await loadScenarioDir(SCENARIOS_DIR);
const scenarios = loaded.flatMap((item) => (item.scenario ? [item.scenario] : []));

describe("resumable-spawn conformance", () => {
	test("scenario declarations statically cover every requirement", async () => {
		expect(loaded.filter((item) => !item.scenario).map((item) => item.errors)).toEqual([]);
		const report = checkRequirementCoverage(scenarios, await loadRequirements());
		// Deliberately static: implementation conformance becomes meaningful only after P6.
		expect(report.ok, formatCoverage(report)).toBe(true);
	});
	const core = scenarios.filter((scenario) => scenario.tier !== "host");
	const host = scenarios.filter((scenario) => scenario.tier === "host");
	test.for(core)("$id", async (scenario) => {
		const result = await runScenario(scenario);
		expect(result.status, formatResults([result])).toBe("pass");
	});
	test.skipIf(host.length > 0).for(host)("$id", async (scenario) => {
		const result = await runScenario(scenario);
		expect(result.status, formatResults([result])).toBe("pass");
	});
});
