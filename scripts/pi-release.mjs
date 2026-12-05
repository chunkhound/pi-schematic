import { parseNpmViewValue, runNpmWithRetry } from "./compat-process.mjs";

/**
 * Bounded context: Pi release resolution.
 *
 * Ubiquitous language
 *  - Pi release: one published version of @earendil-works/pi-coding-agent.
 *  - peer set: the three Pi packages the extension declares as peers (pi-ai,
 *    pi-coding-agent, pi-tui). They always move together with the release.
 *  - pin: an exact version for one package. The lane never installs a range.
 *  - pinned versions: the Pi release and the TypeBox version that release declares.
 *  - resolution: the live registry lookup that discovers the latest release.
 *
 * Two sources produce pinned versions: a live resolution (resolveLatestPi) and the
 * workflow's resolve job (resolvePinnedLatestPi). Both return the same value object,
 * so no downstream context knows which source supplied it.
 */

/** The three direct Pi peers; the synchronization set is a different list (see graph verification). */
export const PI_PEER_PACKAGES = ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"];

const PI_CODING_AGENT = "@earendil-works/pi-coding-agent";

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

/**
 * The pinned versions supplied by the workflow's resolve-latest-pi job. Fail closed:
 * the lanes never resolve the live registry themselves, so a missing pin is a wiring
 * bug and must fail loudly rather than silently re-resolve.
 * @returns {{ piVersion: string, typeboxVersion: string }}
 */
export function resolvePinnedLatestPi() {
	const piVersion = process.env.COMPAT_PI_VERSION;
	const typeboxVersion = process.env.COMPAT_TYPEBOX_VERSION;
	if (!piVersion && !typeboxVersion) {
		throw new Error("COMPAT_PI_VERSION and COMPAT_TYPEBOX_VERSION must be set; the resolve-latest-pi job supplies them");
	}
	if (!piVersion || !typeboxVersion) {
		throw new Error("Set both COMPAT_PI_VERSION and COMPAT_TYPEBOX_VERSION to pin the latest Pi versions");
	}
	return { piVersion, typeboxVersion };
}

/** Exact dependency map for the peer set and TypeBox, keyed by package name. */
export function latestPiDependencies({ piVersion, typeboxVersion }) {
	return Object.fromEntries([...PI_PEER_PACKAGES.map((name) => [name, piVersion]), ["typebox", typeboxVersion]]);
}
