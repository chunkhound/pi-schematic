import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, test } from "vitest";
import { applyStagedTree, stageCompatTree } from "../../scripts/compat-tree-transport.mjs";

function withTempDir(prefix: string, run: (temp: string) => void): void {
	const temp = mkdtempSync(join(tmpdir(), prefix));
	try {
		run(temp);
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}

/** A tree root with the prepared-copy layout and one installed package. */
function writeTreeRoot(root: string, marker: string): void {
	mkdirSync(join(root, "node_modules", "tool"), { recursive: true });
	writeFileSync(join(root, "package.json"), `${JSON.stringify({ name: "fixture-root", marker }, null, 2)}\n`);
	writeFileSync(join(root, "package-lock.json"), '{"lockfileVersion":3}\n');
	writeFileSync(join(root, "node_modules", "tool", "cli.js"), "console.log('tool');\n");
}

test("a staged tree applies onto a prepared copy", () => {
	withTempDir("compat-transport-", (temp) => {
		const copy = join(temp, "copy");
		const treeDir = join(temp, "tree");
		const target = join(temp, "target");
		writeTreeRoot(copy, "staged");
		mkdirSync(target, { recursive: true });

		stageCompatTree(copy, treeDir);
		applyStagedTree(target, treeDir);

		expect(JSON.parse(readFileSync(join(target, "package.json"), "utf8"))).toStrictEqual({ name: "fixture-root", marker: "staged" });
		expect(readFileSync(join(target, "node_modules", "tool", "cli.js"), "utf8")).toBe("console.log('tool');\n");
	});
});

test.skipIf(process.platform === "win32")("staging rewrites absolute bin symlinks as relative", () => {
	withTempDir("compat-transport-links-", (temp) => {
		const copy = join(temp, "copy");
		const treeDir = join(temp, "tree");
		writeTreeRoot(copy, "linked");
		mkdirSync(join(copy, "node_modules", ".bin"), { recursive: true });
		// npm writes an absolute target into the tree root it built.
		symlinkSync(join(copy, "node_modules", "tool", "cli.js"), join(copy, "node_modules", ".bin", "tool"));

		stageCompatTree(copy, treeDir);

		const stagedLink = join(treeDir, "node_modules", ".bin", "tool");
		const target = readlinkSync(stagedLink);
		expect(isAbsolute(target)).toBe(false);
		expect(lstatSync(stagedLink).isSymbolicLink()).toBe(true);
		// The relative link points inside the staged tree, not at the build-time copy.
		expect(readFileSync(join(treeDir, "node_modules", ".bin", target), "utf8")).toBe("console.log('tool');\n");
	});
});
