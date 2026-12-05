import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createCompatCopy, prepareCompatCopy } from "../../scripts/compat-environment.mjs";

function withTempDir(prefix: string, run: (temp: string) => void): void {
	const temp = mkdtempSync(join(tmpdir(), prefix));
	try {
		run(temp);
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}

/** A minimal repository root: a manifest with scripts, a lockfile and a heavy directory. */
function writeRepository(root: string): void {
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, "package.json"), `${JSON.stringify({ name: "fixture-repo", scripts: { prepare: "husky", test: "vitest" } }, null, 2)}\n`);
	writeFileSync(join(root, "package-lock.json"), '{"lockfileVersion":3}\n');
	mkdirSync(join(root, "node_modules"));
	writeFileSync(join(root, "node_modules", "heavy.txt"), "excluded");
}

test("createCompatCopy copies the repository without node_modules", () => {
	withTempDir("compat-copy-", (temp) => {
		const root = join(temp, "repo");
		writeRepository(root);

		const { temp: copyTemp, copy } = createCompatCopy(root, "compat-copy-result-");
		try {
			expect(existsSync(join(copy, "package.json"))).toBe(true);
			expect(existsSync(join(copy, "node_modules"))).toBe(false);
		} finally {
			rmSync(copyTemp, { recursive: true, force: true });
		}
	});
});

test("prepareCompatCopy drops the prepare script and keeps the committed package lock", () => {
	withTempDir("compat-prepare-", (temp) => {
		const root = join(temp, "repo");
		writeRepository(root);
		const { temp: copyTemp, copy } = createCompatCopy(root, "compat-prepare-result-");
		try {
			prepareCompatCopy(copy);

			const manifest: unknown = JSON.parse(readFileSync(join(copy, "package.json"), "utf8"));
			expect(manifest).toStrictEqual({ name: "fixture-repo", scripts: { test: "vitest" } });
			expect(existsSync(join(copy, "package-lock.json"))).toBe(true);
		} finally {
			rmSync(copyTemp, { recursive: true, force: true });
		}
	});
});
