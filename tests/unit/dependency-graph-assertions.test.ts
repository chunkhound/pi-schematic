import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { assertPinnedVersions, assertSynchronizedPackageVersions } from "../../scripts/dependency-graph-assertions.mjs";
import { REPO_ROOT_URL } from "../paths.js";

interface DependencyNode {
	version: string;
	dependencies: Record<string, DependencyNode>;
}

const PI_PACKAGES = ["@earendil-works/pi-agent-core", "@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"];

test("latest compatibility lane guards every installed Pi package", () => {
	// PI_SYNC_PACKAGES in the graph-verification module is the single source of truth for
	// the synchronized Pi set; agent-core must stay in it, and both composition roots must
	// reach that set through the shared pin assertion instead of restating it.
	const assertionsSource = readFileSync(new URL("scripts/dependency-graph-assertions.mjs", REPO_ROOT_URL), "utf8");
	expect(assertionsSource).toMatch(/["']@earendil-works\/pi-agent-core["']/i);
	for (const file of ["scripts/build-compat-tree.mjs", "scripts/test-compat-current.mjs"]) {
		const source = readFileSync(new URL(file, REPO_ROOT_URL), "utf8");
		expect(source).toMatch(/assertPinnedVersions/);
		expect(source).not.toMatch(/@earendil-works\//);
	}
});

function dependency(version: string, dependencies: Record<string, DependencyNode> = {}): DependencyNode {
	return { version, dependencies };
}

function graph(piVersion = "0.99.0", typeboxVersion = "2.0.0"): DependencyNode & { name: string } {
	return {
		name: "synthetic-install",
		version: "1.0.0",
		dependencies: {
			"@earendil-works/pi-ai": dependency(piVersion, { typebox: dependency(typeboxVersion) }),
			"@earendil-works/pi-coding-agent": dependency(piVersion, {
				"@earendil-works/pi-agent-core": dependency(piVersion),
				"@earendil-works/pi-ai": dependency(piVersion, { typebox: dependency(typeboxVersion) }),
				"@earendil-works/pi-tui": dependency(piVersion),
			}),
			"@earendil-works/pi-tui": dependency(piVersion),
			typebox: dependency(typeboxVersion),
		},
	};
}

test("latest assertions accept recursively synchronized Pi and TypeBox versions", () => {
	const current = graph();
	expect(assertSynchronizedPackageVersions(current, PI_PACKAGES)).toBe("0.99.0");
	expect(assertSynchronizedPackageVersions(current, ["typebox"])).toBe("2.0.0");
});

test("latest assertions reject mixed nested Pi and TypeBox versions", () => {
	const mixedCore = graph();
	mixedCore.dependencies["@earendil-works/pi-coding-agent"].dependencies["@earendil-works/pi-agent-core"].version = "0.98.0";
	expect(() => assertSynchronizedPackageVersions(mixedCore, PI_PACKAGES)).toThrow(/synchronized.*0\.98\.0.*0\.99\.0/i);

	const mixedTypebox = graph();
	mixedTypebox.dependencies["@earendil-works/pi-ai"].dependencies.typebox.version = "1.9.0";
	expect(() => assertSynchronizedPackageVersions(mixedTypebox, ["typebox"])).toThrow(/synchronized.*1\.9\.0.*2\.0\.0/i);
});

test("latest assertions reject a graph that does not match the requested pin", () => {
	const current = graph();
	expect(assertPinnedVersions(current, { piVersion: "0.99.0", typeboxVersion: "2.0.0" })).toStrictEqual({
		piVersion: "0.99.0",
		typeboxVersion: "2.0.0",
	});
	expect(() => assertPinnedVersions(current, { piVersion: "0.98.0", typeboxVersion: "2.0.0" })).toThrow(
		/Expected installed Pi 0\.98\.0 from the requested pin; the graph reports 0\.99\.0/,
	);
	expect(() => assertPinnedVersions(current, { piVersion: "0.99.0", typeboxVersion: "1.9.0" })).toThrow(
		/Expected installed TypeBox 1\.9\.0 from the requested pin; the graph reports 2\.0\.0/,
	);
});

test("latest assertions reject a range pin instead of claiming a match", () => {
	expect(() => assertPinnedVersions(graph(), { piVersion: "^0.99.0", typeboxVersion: "2.0.0" })).toThrow(/Expected installed Pi \^0\.99\.0/);
});
