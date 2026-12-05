import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

/**
 * Bounded context: compat environment.
 *
 * Ubiquitous language
 *  - repository copy: an unmodified copy of this repository in a temp directory.
 *  - prepared copy: the repository copy after its prepare hook is removed. It keeps
 *    the committed package-lock.json, which is the stable basis of the derived tree.
 *  - prepared-copy layout (shared kernel): package.json, package-lock.json and
 *    node_modules at the copy root. Every other compat context reads that layout and
 *    never defines its own.
 *
 * This context copies and shapes files. It runs no package manager and reads no
 * registry, so it cannot fail for reasons outside the filesystem.
 */

/** Directories that would make the copy heavy or non-reproducible. */
const EXCLUDED = [".git", ".cache", "coverage", "node_modules", "openspec"];

/** Copy the repository into a new temp directory and return both the temp root and the copy. */
export function createCompatCopy(root, prefix) {
	const temp = mkdtempSync(join(tmpdir(), prefix));
	const copy = join(temp, "source");
	cpSync(root, copy, {
		recursive: true,
		filter: (source) => !EXCLUDED.includes(basename(source)),
	});
	return { temp, copy };
}

/**
 * Turn a repository copy into a prepared copy: drop the prepare script so installing
 * the copy cannot run the repository's own prepare step.
 */
export function prepareCompatCopy(copy) {
	const packagePath = join(copy, "package.json");
	const packageJson = JSON.parse(readFileSync(packagePath, "utf8"));
	if (packageJson.scripts) {
		delete packageJson.scripts.prepare;
	}
	writeFileSync(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);
}
