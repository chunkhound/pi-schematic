/**
 * Bounded context: graph verification.
 *
 * Ubiquitous language
 *  - installed graph: the tree reported by `npm ls --all --json`, read by npm CLI adaptation.
 *  - synchronized set: the package names that must resolve to one version at every depth.
 *    The Pi set always includes pi-agent-core, which the coding agent pulls in transitively.
 *  - occurrence: one appearance of a synchronized package at some path in the graph.
 *  - requested pin: the exact Pi and TypeBox versions the run asked for. A synchronized
 *    graph must also equal that pin, or the evidence would name versions it never tested.
 *
 * This context judges a graph. It runs no package manager and reads no files, so it is a
 * pure function of the graph, the synchronized set and the requested pin.
 */

/** The Pi packages whose installed versions must be synchronized to the resolved pin. */
const PI_SYNC_PACKAGES = ["@earendil-works/pi-agent-core", "@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"];

function collectPackageOccurrences(graph, packageNames) {
	const targets = new Set(packageNames);
	const occurrences = new Map(packageNames.map((name) => [name, []]));

	function visit(node, path) {
		if (!node || typeof node !== "object" || !node.dependencies || typeof node.dependencies !== "object") {
			return;
		}
		for (const [name, dependency] of Object.entries(node.dependencies)) {
			const dependencyPath = `${path} > ${name}`;
			if (targets.has(name)) {
				occurrences.get(name).push({
					path: dependencyPath,
					version: typeof dependency?.version === "string" ? dependency.version : undefined,
				});
			}
			visit(dependency, dependencyPath);
		}
	}

	visit(graph, graph?.name ?? "root");
	return occurrences;
}

function formatVersion(version) {
	return version ?? "missing version";
}

export function assertSynchronizedPackageVersions(graph, packageNames) {
	if (packageNames.length === 0) {
		throw new Error("Pass at least one package name to synchronize");
	}
	const occurrences = collectPackageOccurrences(graph, packageNames);
	const packages = [];

	for (const name of packageNames) {
		const namedPackages = occurrences.get(name);
		if (namedPackages.length === 0) {
			throw new Error(`Expected ${name} in the dependency graph, found no occurrences`);
		}
		packages.push(...namedPackages.map((occurrence) => ({ name, ...occurrence })));
	}

	const versions = [...new Set(packages.map(({ version }) => formatVersion(version)))].sort();
	if (versions.length !== 1) {
		const found = packages.map(({ name, path, version }) => `${name}@${formatVersion(version)} at ${path}`).join(", ");
		throw new Error(`Expected synchronized package versions; found ${versions.join(", ")}: ${found}`);
	}
	if (packages[0].version === undefined) {
		throw new Error(`Expected synchronized package versions; found missing version`);
	}
	return packages[0].version;
}

/**
 * Assert that the synchronized Pi set and TypeBox equal the requested pin, and return them.
 * Fails closed: a range pin never equals an installed version, and the lane's resolution
 * contract declares pins exact, so a range means the Pi release changed that contract.
 */
export function assertPinnedVersions(graph, { piVersion, typeboxVersion }) {
	const installedPi = assertSynchronizedPackageVersions(graph, PI_SYNC_PACKAGES);
	if (installedPi !== piVersion) {
		throw new Error(`Expected installed Pi ${piVersion} from the requested pin; the graph reports ${installedPi}`);
	}
	const installedTypebox = assertSynchronizedPackageVersions(graph, ["typebox"]);
	if (installedTypebox !== typeboxVersion) {
		throw new Error(`Expected installed TypeBox ${typeboxVersion} from the requested pin; the graph reports ${installedTypebox}`);
	}
	return { piVersion: installedPi, typeboxVersion: installedTypebox };
}
