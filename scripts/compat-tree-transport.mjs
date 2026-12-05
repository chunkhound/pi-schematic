import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * Bounded context: tree transport.
 *
 * Ubiquitous language
 *  - tree root: a directory holding the prepared-copy layout (package.json,
 *    package-lock.json, node_modules).
 *  - staged tree: a copy of a tree root, made relocatable and written to a transport
 *    directory. A staged tree is the payload that crosses a job boundary.
 *  - relocatable: every internal reference resolves inside the tree root, so moving or
 *    copying the directory keeps the tree usable.
 *
 * Both functions take the prepared copy first and the transport directory second, so
 * the argument order names the roles and never the direction of the copy.
 *
 * This context moves trees. It knows no Pi version, runs no package manager, and makes
 * no statement about whether a tree is correct.
 */

/**
 * npm may write absolute symlinks in node_modules/.bin (observed on npm 11: every bin
 * links back to the build-time tree root). Relocating the tree would leave those links
 * dangling, so rewrite absolute .bin symlinks as relative to the relocated node_modules.
 * Windows .cmd shims are not symlinks and are left untouched.
 */
function relativizeBinSymlinks(nodeModulesDir) {
	const binDir = join(nodeModulesDir, ".bin");
	if (!existsSync(binDir)) {
		return;
	}
	for (const entry of readdirSync(binDir)) {
		const linkPath = join(binDir, entry);
		if (!lstatSync(linkPath).isSymbolicLink()) {
			continue;
		}
		const target = readlinkSync(linkPath);
		if (!target.startsWith(sep)) {
			continue; // already relative
		}
		const marker = `${sep}node_modules${sep}`;
		const markerIndex = target.lastIndexOf(marker);
		if (markerIndex === -1) {
			continue;
		}
		const remainder = target.slice(markerIndex + marker.length);
		rmSync(linkPath);
		symlinkSync(relative(binDir, join(nodeModulesDir, remainder)), linkPath);
	}
}

/** Make a tree root relocatable and write it to treeDir as a staged tree. */
export function stageCompatTree(copy, treeDir) {
	mkdirSync(treeDir, { recursive: true });
	copyFileSync(join(copy, "package.json"), join(treeDir, "package.json"));
	copyFileSync(join(copy, "package-lock.json"), join(treeDir, "package-lock.json"));
	cpSync(join(copy, "node_modules"), join(treeDir, "node_modules"), { recursive: true, force: true });
	relativizeBinSymlinks(join(treeDir, "node_modules"));
}

/** Apply a staged tree from treeDir onto a prepared copy: the consumer never installs. */
export function applyStagedTree(copy, treeDir) {
	copyFileSync(join(treeDir, "package.json"), join(copy, "package.json"));
	copyFileSync(join(treeDir, "package-lock.json"), join(copy, "package-lock.json"));
	cpSync(join(treeDir, "node_modules"), join(copy, "node_modules"), { recursive: true, force: true });
}
