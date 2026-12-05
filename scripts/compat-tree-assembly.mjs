import { runNpmWithRetry } from "./compat-process.mjs";
import { latestPiDependencies } from "./pi-release.mjs";

/**
 * Bounded context: derived tree assembly.
 *
 * Ubiquitous language
 *  - basis: the prepared copy's committed package-lock.json.
 *  - derived tree: the install tree produced by overlaying the pinned versions on the
 *    basis. The overlay is exact, so it adds no new ranges of its own.
 *  - overlay: one npm install that writes the pins into package.json and the lockfile.
 *
 * Assembly installs; it does not judge the result. Verification is a separate context.
 */

const PI_AGENT_CORE = "@earendil-works/pi-agent-core";

/**
 * npm arguments that overlay the pinned versions on the basis. Pi agent-core is an
 * exact devDependency, so it moves with the other Pi packages; otherwise the floor pin
 * stays top-level and the latest coding-agent nests its own exact agent-core copy.
 */
function derivedInstallArgs({ piVersion, typeboxVersion }) {
	return [
		"install",
		"--ignore-scripts",
		"--save-dev",
		"--save-exact",
		...Object.entries(latestPiDependencies({ piVersion, typeboxVersion })).map(([name, version]) => `${name}@${version}`),
		`${PI_AGENT_CORE}@${piVersion}`,
	];
}

/** Overlay the pinned versions on the prepared copy, producing the derived tree. */
export async function installDerivedTree(copy, versions) {
	await runNpmWithRetry(copy, derivedInstallArgs(versions));
}
