import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createCompatCopy, prepareCompatCopy } from "./compat/environment.mjs";
import { writeCompatArtifacts, writeCompatDiagnostics, writeCompatGraph } from "./compat/evidence.mjs";
import { assertSynchronizedPackageVersions } from "./compat/graph.mjs";
import { readInstalledGraph, runNpmWithRetry } from "./compat/npm.mjs";
import { PI_AGENT_CORE, PI_SYNC_PACKAGES, TYPEBOX } from "./compat/packages.mjs";
import { latestPiDependencies, resolveLatestPi } from "./compat/release.mjs";
import { repoRootFromScript, runChecked } from "./compat/runtime.mjs";

const ROOT = repoRootFromScript(import.meta.url);

// The unit tests the compat lane runs in the Vitest unit project.
const COMPAT_UNIT_FILES = [
	"tests/unit/spawn-runtime-compatibility.test.ts",
	"tests/unit/spawn-lifecycle.test.ts",
	"tests/unit/spawn-event.test.ts",
	"tests/unit/spawn-render.test.ts",
	"tests/unit/frontmatter-cache.test.ts",
	"tests/unit/spawn.test.ts",
	"tests/unit/readonly-spawn.test.ts",
	"tests/unit/model-group-frontmatter.test.ts",
	"tests/unit/model-groups-crud.test.ts",
	"tests/unit/model-groups-integration.test.ts",
	"tests/unit/handoff.test.ts",
	"tests/unit/handoff-boundary-session.test.ts",
	"tests/unit/notebook.test.ts",
	"tests/unit/prompt-sections.test.ts",
	"tests/unit/readonly-frontmatter.test.ts",
	"tests/unit/readonly-mode.test.ts",
	"tests/unit/system-prompt.test.ts",
	"tests/unit/module-evaluation-order.test.ts",
	"tests/unit/pi-module-identity.test.ts",
	"tests/unit/test-host.test.ts",
];

// Vitest ignores a file filter that matches no file when another filter matches, so a listed file
// that does not exist, or that the unit project does not include, would silently not run while the
// lane passes. The unit project runs `tests/unit/**/*.test.ts`. The check compares the paths as
// written, so each entry is a normalized path relative to the repository root, whatever the working
// directory.
function assertCompatTestFiles(files) {
	const missing = files.filter((file) => !existsSync(join(ROOT, file)));
	if (missing.length > 0) {
		throw new Error(`The compat lane lists test files that do not exist: ${missing.join(", ")}`);
	}
	const outside = files.filter((file) => !(file.startsWith("tests/unit/") && file.endsWith(".test.ts")));
	if (outside.length > 0) {
		throw new Error(`The compat lane lists test files outside the unit project: ${outside.join(", ")}`);
	}
}

const isMain = import.meta.url === pathToFileURL(process.argv[1] ?? "").href;

async function main() {
	assertCompatTestFiles(COMPAT_UNIT_FILES);
	const artifactDir = process.env.COMPAT_ARTIFACT_DIR;
	const { temp, copy } = createCompatCopy(ROOT, "pi-schematic-current-");

	try {
		prepareCompatCopy(copy);

		const latestPi = await resolveLatestPi(copy);
		// WHY: agent-core is an exact devDependency, so it must move with the other Pi packages here, or
		// the floor pin stays top-level and the latest coding-agent nests its own exact agent-core copy.
		await runNpmWithRetry(copy, [
			"install",
			"--ignore-scripts",
			"--save-dev",
			"--save-exact",
			...Object.entries(latestPiDependencies(latestPi)).map(([name, version]) => `${name}@${version}`),
			`${PI_AGENT_CORE}@${latestPi.piVersion}`,
		]);
		const graph = await readInstalledGraph(copy);
		writeCompatGraph(artifactDir, graph);
		const piVersion = assertSynchronizedPackageVersions(graph, PI_SYNC_PACKAGES);
		assertSynchronizedPackageVersions(graph, [TYPEBOX]);

		await runNpmWithRetry(copy, ["run", "typecheck"]);
		await runNpmWithRetry(copy, ["exec", "audit-ci", "--", "--config", "audit-ci.jsonc"]);
		runChecked(process.execPath, ["./node_modules/vitest/vitest.mjs", "run", "--project", "unit", ...COMPAT_UNIT_FILES], { cwd: copy });
		runChecked(process.execPath, ["./node_modules/vitest/vitest.mjs", "run", "--project", "e2e"], { cwd: copy });
		writeCompatArtifacts(artifactDir, copy, { piVersion, typeboxVersion: latestPi.typeboxVersion });
		process.stdout.write(`Current synchronized Pi compatibility passed at ${piVersion}.\n`);
	} catch (error) {
		writeCompatDiagnostics(artifactDir, copy, error);
		throw error;
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}

if (isMain) {
	await main();
}
