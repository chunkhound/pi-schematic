/**
 * The pi-events/v1 conformance corpus on the real-host lane: every fixture of
 * contracts/pi-events/v1/fixtures that the real-host adapter (`real-host-adapter.ts`) supports runs
 * against the real pi CLI, with the same runner and oracle as the deterministic lane
 * (tests/unit/public-events.test.ts). Each observer mode runs in its own pi process.
 *
 * Fixtures the adapter does not support are explicit named exclusions, never passes: both the
 * deterministic-only corpus and real-host fixtures whose OS sandbox capability this machine lacks
 * have "(excluded on this lane)" tests. A real-host fixture excluded for any other reason fails.
 */

import { describe, expect, test } from "vitest";
import type { Fixture } from "../conformance/protocol.js";
import { loadFixtures, missingCapabilities, modeCount, runFixture } from "../conformance/runner.js";
import { createPiRealHostAdapter, realHostBarrierPhases } from "./real-host-adapter.js";
import { realHostTestTimeoutFor } from "./real-host.js";

const fixtures = loadFixtures();
const realHostFixtures = fixtures.filter(({ fixture }) => fixture.requires.includes("real-host") || fixture.requires.length === 0);

// Partitioned before the tests by the adapter's declared capabilities (no pi process starts for
// this), so an excluded fixture is named, never a conditional or skipped test. A supported fixture
// using an action the adapter lacks fails (runner.ts), never an exclusion.
const lane = createPiRealHostAdapter(0);
const unsupportedBy = (fixture: Fixture): string[] => missingCapabilities(fixture, lane);
const supported = realHostFixtures.filter(({ fixture }) => unsupportedBy(fixture).length === 0);
const excluded = realHostFixtures.filter(({ fixture }) => unsupportedBy(fixture).length > 0);
const deterministicOnly = fixtures.filter((loaded) => !realHostFixtures.includes(loaded));

describe("conformance corpus on the real host", () => {
	test("the real-host lane has fixtures for every family", () => {
		const families = new Set(realHostFixtures.map(({ family }) => family));
		expect([...families].sort()).toStrictEqual(["common", "handoff", "handoff-request-watchdog", "model-groups-frontmatter", "notebook", "readonly", "spawn"]);
	});

	for (const { file, fixture } of supported) {
		const phases = realHostBarrierPhases(fixture.steps);
		test(file, { timeout: realHostTestTimeoutFor(modeCount(fixture), phases) }, async () => {
			const result = await runFixture(fixture, () => createPiRealHostAdapter(phases));
			expect(result.status === "failed" ? result.failures : [], `${fixture.id} failures`).toStrictEqual([]);
			expect(result.status, fixture.id).toBe("passed");
		});
	}

	// Only an OS sandbox capability may exclude a fixture that claims the real-host lane.
	test.for(excluded.map((loaded) => [loaded.file, loaded] as const))("%s (excluded on this lane)", ([, { fixture }]) => {
		expect(
			unsupportedBy(fixture).filter((missing) => !missing.startsWith("os-sandbox-")),
			`${fixture.id} is unsupported on the real host`,
		).toStrictEqual([]);
	});

	// Account for deterministic-only fixtures in the report instead of silently omitting them.
	test.for(deterministicOnly.map((loaded) => [loaded.file, loaded] as const))("%s (excluded on this lane)", ([, { fixture }]) => {
		expect(fixture.requires, `${fixture.id} is a deterministic-only fixture`).toContain("deterministic-core");
		expect(unsupportedBy(fixture), `${fixture.id} must really be unsupported`).not.toStrictEqual([]);
	});
});
