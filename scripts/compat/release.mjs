import { parseNpmViewValue, runNpmWithRetry } from "./npm.mjs";
import { PI_CODING_AGENT, PI_PEER_PACKAGES, TYPEBOX } from "./packages.mjs";

/**
 * Module: Pi release resolution.
 *
 * - Pi release: one published version of @earendil-works/pi-coding-agent.
 * - peer set: the three Pi packages the extension declares as peers. They always move
 *   together with the release.
 * - pinned versions: the Pi release and the TypeBox version that release declares.
 * - resolution: the live registry lookup that discovers the latest release.
 *
 * Both lanes resolve the same release and pass the returned value object to the npm
 * adapter, so no downstream module knows how the versions were found.
 */

/** Resolve one current Pi release and the exact TypeBox version it requires. */
export async function resolveLatestPi(copy, options = {}) {
	const piStdout = (await runNpmWithRetry(copy, ["view", `${PI_CODING_AGENT}@latest`, "version", "--json"], { ...options, capture: true })).stdout;
	const piVersion = parseNpmViewValue(piStdout);
	if (typeof piVersion !== "string" || !piVersion) {
		throw new Error(`Latest Pi coding-agent did not declare a usable version: ${JSON.stringify(piStdout)}`);
	}
	const typeboxStdout = (
		await runNpmWithRetry(copy, ["view", `${PI_CODING_AGENT}@${piVersion}`, "dependencies.typebox", "--json"], { ...options, capture: true })
	).stdout;
	const typeboxVersion = parseNpmViewValue(typeboxStdout);
	if (typeof typeboxVersion !== "string" || !typeboxVersion) {
		throw new Error(`Pi coding-agent ${piVersion} did not declare a usable TypeBox version: ${JSON.stringify(typeboxStdout)}`);
	}
	return { piVersion, typeboxVersion };
}

/** Exact dependency map for the peer set and TypeBox, keyed by package name. */
export function latestPiDependencies({ piVersion, typeboxVersion }) {
	return Object.fromEntries([...PI_PEER_PACKAGES.map((name) => [name, piVersion]), [TYPEBOX, typeboxVersion]]);
}
