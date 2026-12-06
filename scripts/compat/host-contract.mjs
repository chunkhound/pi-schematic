import { existsSync } from "node:fs";
import { join } from "node:path";
import { runNpmWithRetry } from "./npm.mjs";

/**
 * Module: packaged host contract.
 *
 * - host graph: the tree that `npm ls --json` reports for the packed extension and the
 *   packages the host supplies.
 * - nested peer: a Pi or TypeBox copy inside the packed extension's own node_modules.
 *   The packed extension must not own one; the host supplies these packages.
 *
 * This module judges a host install. It does not pack, copy or install.
 */

const EXTENSION = "@chunkhound/pi-schematic";

/** Read the host graph and fail when the packed extension is missing from it. */
export async function readHostGraph(hostDir, packageNames) {
	const { stdout } = await runNpmWithRetry(hostDir, ["ls", "--json", EXTENSION, ...packageNames], { capture: true });
	const graph = JSON.parse(stdout);
	if (!graph.dependencies?.[EXTENSION]) {
		throw new Error("Packed extension is missing from host graph");
	}
	return graph;
}

/** Fail when the packed extension owns a nested copy of any supplied package. */
export function assertNoNestedPeers(hostDir, packageNames) {
	for (const name of packageNames) {
		const nested = join(hostDir, "node_modules", "@chunkhound", "pi-schematic", "node_modules", ...name.split("/"), "package.json");
		if (existsSync(nested)) {
			throw new Error(`Packed extension owns nested peer ${name}`);
		}
	}
}
