// `npm run test:mutants` entry. Env: CONFORMANCE_ADAPTER (mixed|host|in-process, as test:conformance),
// MUTANTS_ALLOW_PREIMPL=1 (exit 0 when the gate is merely "not yet meaningful"), MUTANTS_JSON=<file> (write the JSON report),
// MUTANTS_ONLY=M1,M2 (restrict to listed mutants; debugging only).
import { writeFile } from "node:fs/promises";
import { formatGate, gateExitCode, runGate } from "./mutant-gate.js";
import { adapterForMode, loadMutants, loadScenarioDir, runScenario, SCENARIOS_DIR } from "./runner.js";

const adapters = await adapterForMode();

const only = process.env.MUTANTS_ONLY?.split(",")
	.map((s) => s.trim())
	.filter(Boolean);
const mutants = (await loadMutants()).filter((m) => only === undefined || only.includes(m.id));
const report = await runGate({ mutants, loaded: await loadScenarioDir(SCENARIOS_DIR) }, (sc, mutant) => {
	return runScenario(sc, { mutant, createAdapter: adapters.factoryFor(sc) });
});
process.stdout.write(`${formatGate(report)}\n`);
const jsonOut = process.env.MUTANTS_JSON;
if (jsonOut !== undefined && jsonOut !== "") {
	await writeFile(jsonOut, JSON.stringify(report, null, 2));
}
process.exit(gateExitCode(report, process.env.MUTANTS_ALLOW_PREIMPL === "1"));
