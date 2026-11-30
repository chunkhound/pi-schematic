// The portable pi-events/v1 conformance runner: loads the fixture corpus, checks each fixture
// against the fixture grammar, runs it once per observer mode on a fresh adapter, and hands the
// traces to the oracle. Any stack can reuse this flow with its own adapter.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { CONTRACT_DIR, compileSchema, evaluateFixture, loadContract, type ModeTrace } from "./oracle.js";
import type { Adapter, AdapterFactory, Fixture, ObserverMode } from "./protocol.js";

export interface LoadedFixture {
	/** Path relative to the contract directory, e.g. fixtures/common/obs-isolation-001.json. */
	file: string;
	/** The family directory the fixture lives in. */
	family: string;
	fixture: Fixture;
}

function listJson(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			return listJson(path);
		}
		return entry.isFile() && entry.name.endsWith(".json") ? [path] : [];
	});
}

/** Every fixture file under the manifest's fixture root, checked against fixture.schema.json; throws on the first malformed one. */
export function loadFixtures(): LoadedFixture[] {
	const { manifest } = loadContract();
	const grammar = compileSchema(JSON.parse(readFileSync(join(CONTRACT_DIR, manifest.fixtureSchema), "utf8")));
	// fixture.schema.json is the grammar the Fixture type mirrors; a value that follows it is a Fixture.
	const followsGrammar = (value: unknown): value is Fixture => grammar.Check(value);
	const root = join(CONTRACT_DIR, manifest.fixtureRoot);
	return listJson(root)
		.sort()
		.map((path) => {
			const file = relative(CONTRACT_DIR, path).split("\\").join("/");
			const family = relative(root, path).split(/[\\/]/)[0];
			if (!manifest.fixtureFamilies.includes(family)) {
				throw new Error(`${file} is in ${family}, which the manifest does not list as a fixture family`);
			}
			const value: unknown = JSON.parse(readFileSync(path, "utf8"));
			if (!followsGrammar(value)) {
				const errors = grammar
					.Errors(value)
					.slice(0, 3)
					.map((error) => `${error.instancePath || "/"} ${error.message}`);
				throw new Error(`${file} does not follow the fixture grammar: ${errors.join("; ")}`);
			}
			return { file, family, fixture: value };
		});
}

const BASELINE: ObserverMode = { name: "baseline", observers: [] };

/** The fixture's observer modes, with the no-observer baseline first. */
function observerModes(fixture: Fixture): ObserverMode[] {
	const modes = fixture.observerModes ?? [];
	const first = modes.at(0);
	return first?.observers.length === 0 && (first.faults ?? []).length === 0 ? modes : [BASELINE, ...modes];
}

/** How many observer modes (each a fresh adapter, and on the real host a fresh pi process) `fixture` runs. */
export function modeCount(fixture: Fixture): number {
	return observerModes(fixture).length;
}

/** The capabilities `fixture` requires that `adapter` lacks: a nonempty list makes it unsupported there (an exclusion). */
export function missingCapabilities(fixture: Fixture, adapter: Pick<Adapter, "capabilities">): string[] {
	return fixture.requires.filter((capability) => !adapter.capabilities.includes(capability));
}

export type FixtureResult =
	{ status: "passed"; traces: ModeTrace[] } | { status: "failed"; failures: string[]; traces: ModeTrace[] } | { status: "unsupported"; missing: string[] };

/** Run `fixture` on fresh adapters from `factory`, one per observer mode, and evaluate it. */
export async function runFixture(fixture: Fixture, factory: AdapterFactory): Promise<FixtureResult> {
	const probe = factory();
	const missing = missingCapabilities(fixture, probe);
	if (missing.length > 0) {
		return { status: "unsupported", missing };
	}
	// An adapter that has every required capability must implement every action (adapter-protocol.md
	// §1): an unknown action is an adapter or fixture defect, a failure, never an exclusion.
	const unknownActions = [...new Set(fixture.steps.map((step) => step.act))].filter((act) => !probe.actions.includes(act));
	if (unknownActions.length > 0) {
		return { status: "failed", failures: unknownActions.map((act) => `the adapter has every required capability but no action ${act}`), traces: [] };
	}
	const traces: ModeTrace[] = [];
	const failures: string[] = [];
	for (const mode of observerModes(fixture)) {
		const adapter = factory();
		try {
			await adapter.open(fixture.given ?? {}, mode);
			for (const [index, step] of fixture.steps.entries()) {
				try {
					await adapter.act(step);
				} catch (error) {
					throw new Error(`step ${index} (${step.act}): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
				}
			}
			traces.push({ mode, trace: await adapter.observe() });
		} catch (error) {
			failures.push(`[${mode.name}] adapter: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			await adapter.close();
		}
	}
	if (failures.length === 0) {
		failures.push(...evaluateFixture(fixture, traces));
	}
	return failures.length === 0 ? { status: "passed", traces } : { status: "failed", failures, traces };
}
