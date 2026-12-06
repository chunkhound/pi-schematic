import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

/**
 * Module: compat environment.
 *
 * - repository copy: an unmodified copy of this repository in a temp directory.
 * - prepared copy: the repository copy after its prepare hook is removed and its
 *   committed lockfile is dropped, so the lane resolves its own install tree.
 *
 * This module copies and shapes files. It runs no package manager and reads no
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
	rmSync(join(copy, "package-lock.json"), { force: true });
	const packagePath = join(copy, "package.json");
	const packageJson = JSON.parse(readFileSync(packagePath, "utf8"));
	if (packageJson.scripts) {
		delete packageJson.scripts.prepare;
	}
	writeFileSync(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);
}
