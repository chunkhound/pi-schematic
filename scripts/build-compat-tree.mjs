import { rmSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createCompatCopy, prepareCompatCopy } from "./compat-environment.mjs";
import { writeCompatArtifacts, writeCompatDiagnostics, writeCompatGraph } from "./compat-evidence.mjs";
import { readInstalledGraph } from "./compat-process.mjs";
import { assertPinnedVersions } from "./dependency-graph-assertions.mjs";
import { installDerivedTree } from "./compat-tree-assembly.mjs";
import { applyStagedTree, stageCompatTree } from "./compat-tree-transport.mjs";
import { resolvePinnedLatestPi } from "./pi-release.mjs";
import { repoRootFromScript } from "./script-runtime.mjs";

const ROOT = repoRootFromScript(import.meta.url);

/**
 * Producer of the derived compatibility tree. Builds the install tree for pi@latest
 * over the committed lockfile, or validates an already-staged tree (a cache restore
 * hit), stages the payload to COMPAT_TREE_DIR for consumers, and fails loudly on any
 * mismatch. Never salvages: a bad tree is a red run, not a rebuild.
 *
 * Modes (COMPAT_TREE_MODE):
 *  - build (default): derive fresh (prepare + overlay exact Pi pins), validate, stage.
 *  - validate: COMPAT_TREE_DIR already holds a staged tree (a cache restore); apply it,
 *    validate, do not install. It is already staged, so it is not staged again.
 */
async function main() {
	const artifactDir = process.env.COMPAT_ARTIFACT_DIR;
	const treeDir = process.env.COMPAT_TREE_DIR;
	const mode = process.env.COMPAT_TREE_MODE ?? "build";
	if (!treeDir) {
		throw new Error("COMPAT_TREE_DIR must be set; the producer stages the install tree there");
	}
	if (mode !== "build" && mode !== "validate") {
		throw new Error(`Unknown COMPAT_TREE_MODE ${JSON.stringify(mode)}; expected build or validate`);
	}

	const { temp, copy } = createCompatCopy(ROOT, "pi-schematic-build-");

	try {
		prepareCompatCopy(copy);

		const latestPi = resolvePinnedLatestPi();
		if (mode === "build") {
			await installDerivedTree(copy, latestPi);
		} else {
			applyStagedTree(copy, treeDir);
		}

		const graph = await readInstalledGraph(copy);
		writeCompatGraph(artifactDir, graph);
		const versions = assertPinnedVersions(graph, latestPi);

		if (mode === "build") {
			// A restored tree already sits at treeDir; staging it again would copy it onto itself.
			stageCompatTree(copy, treeDir);
		}
		writeCompatArtifacts(artifactDir, copy, versions);
		process.stdout.write(`Derived Pi compatibility tree ${mode === "validate" ? "validated" : "built"} at pi ${versions.piVersion}.\n`);
	} catch (error) {
		writeCompatDiagnostics(artifactDir, copy, error);
		throw error;
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	await main();
}
