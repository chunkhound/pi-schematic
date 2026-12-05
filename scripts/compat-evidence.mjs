import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Bounded context: evidence recording.
 *
 * Ubiquitous language
 *  - evidence: the files a lane leaves behind to explain one run.
 *  - success evidence: the package-lock.json the tests ran against, plus versions.txt
 *    (pi, typebox and node).
 *  - failure evidence: the package-lock.json when the copy has one, plus failure.txt.
 *
 * This context records; it decides nothing and asserts nothing. Both lanes pass the same
 * tree root they tested, so evidence always describes the tested tree. The recorded
 * installed graph is evidence too: dependency-graph.json comes from this context, never
 * from a lane's own writeFileSync.
 */

function copyCompatPackageLock(artifactDir, sourceDir, required = false) {
	const packageLock = join(sourceDir, "package-lock.json");
	if (!existsSync(packageLock)) {
		if (required) {
			throw new Error(`Expected compatibility package lock at ${packageLock}`);
		}
		return;
	}
	copyFileSync(packageLock, join(artifactDir, "package-lock.json"));
}

/** Write the installed graph the lane judged as evidence; does nothing without an artifact directory. */
export function writeCompatGraph(artifactDir, graph) {
	if (!artifactDir) {
		return;
	}
	mkdirSync(artifactDir, { recursive: true });
	writeFileSync(join(artifactDir, "dependency-graph.json"), JSON.stringify(graph, null, 2));
}

/** Write success evidence; does nothing without an artifact directory. */
export function writeCompatArtifacts(artifactDir, sourceDir, { piVersion, typeboxVersion }) {
	if (!artifactDir) {
		return;
	}
	mkdirSync(artifactDir, { recursive: true });
	copyCompatPackageLock(artifactDir, sourceDir, true);
	writeFileSync(join(artifactDir, "versions.txt"), `pi=${piVersion}\ntypebox=${typeboxVersion}\nnode=${process.version}\n`);
}

/** Write failure evidence; does nothing without an artifact directory. */
export function writeCompatDiagnostics(artifactDir, sourceDir, error) {
	if (!artifactDir) {
		return;
	}
	mkdirSync(artifactDir, { recursive: true });
	copyCompatPackageLock(artifactDir, sourceDir);
	writeFileSync(join(artifactDir, "failure.txt"), String(error));
}
