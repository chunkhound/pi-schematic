import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { repoRootFromScript, runChecked } from "../../scripts/script-runtime.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

test("repoRootFromScript decodes native paths containing spaces", () => {
	const expectedRoot = resolve(tmpdir(), "compat repo with spaces");
	const scriptUrl = pathToFileURL(join(expectedRoot, "scripts", "check.mjs")).href;
	expect(repoRootFromScript(scriptUrl)).toBe(expectedRoot);
});

test("runChecked reports process launch failures", () => {
	expect(() => runChecked("pi-schematic-command-that-does-not-exist", [], { cwd: REPO_ROOT, capture: true })).toThrow(
		expect.toSatisfy((error: unknown) => {
			expect(String(error)).toMatch(/error\.stack:/);
			expect(String(error)).toMatch(/status: null/);
			return true;
		}),
	);
});

test("runChecked reports nonzero status and captured output", () => {
	expect(() =>
		runChecked(process.execPath, ["-e", "process.stdout.write('stdout sentinel'); process.stderr.write('stderr sentinel'); process.exit(7)"], {
			cwd: REPO_ROOT,
			capture: true,
		}),
	).toThrow(
		expect.toSatisfy((error: unknown) => {
			expect(String(error)).toMatch(/status: 7/);
			expect(String(error)).toMatch(/stdout sentinel/);
			expect(String(error)).toMatch(/stderr sentinel/);
			return true;
		}),
	);
});

test("runChecked truncates oversized diagnostic output", () => {
	const payload = "x".repeat(9000);
	expect(() =>
		runChecked(process.execPath, ["-e", "process.stderr.write(process.env.PAYLOAD); process.exit(7)"], {
			cwd: REPO_ROOT,
			capture: true,
			env: { ...process.env, PAYLOAD: payload },
		}),
	).toThrow(
		expect.toSatisfy((error: unknown) => {
			expect(String(error)).toMatch(/\[truncated 808 chars\]/);
			expect(String(error)).not.toContain(payload);
			return true;
		}),
	);
});
