import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { writeCompatArtifacts, writeCompatDiagnostics, writeCompatGraph } from "../../scripts/compat-evidence.mjs";

function withTempDir(prefix: string, run: (temp: string) => void): void {
	const temp = mkdtempSync(join(tmpdir(), prefix));
	try {
		run(temp);
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}

test("writeCompatArtifacts does nothing when artifacts are disabled", () => {
	withTempDir("compat-artifact-disabled-", (temp) => {
		const artifactDir = join(temp, "artifacts");
		writeCompatArtifacts(undefined, join(temp, "source"), { piVersion: "1.2.3", typeboxVersion: "4.5.6" });
		expect(existsSync(artifactDir)).toBe(false);
	});
});

test("writeCompatArtifacts writes reproducible successful compatibility artifacts", () => {
	withTempDir("compat-artifact-success-", (temp) => {
		const sourceDir = join(temp, "source");
		const artifactDir = join(temp, "artifacts");
		const packageLock = '{"lockfileVersion":3}\n';
		mkdirSync(sourceDir);
		writeFileSync(join(sourceDir, "package-lock.json"), packageLock);

		writeCompatArtifacts(artifactDir, sourceDir, { piVersion: "1.2.3", typeboxVersion: "4.5.6" });

		expect(readFileSync(join(artifactDir, "package-lock.json"), "utf8")).toBe(packageLock);
		expect(readFileSync(join(artifactDir, "versions.txt"), "utf8")).toBe(`pi=1.2.3\ntypebox=4.5.6\nnode=${process.version}\n`);
	});
});

test("writeCompatArtifacts rejects a successful artifact without its package lock", () => {
	withTempDir("compat-artifact-missing-lock-", (temp) => {
		const sourceDir = join(temp, "source");
		mkdirSync(sourceDir);
		expect(() => {
			writeCompatArtifacts(join(temp, "artifacts"), sourceDir, { piVersion: "1.2.3", typeboxVersion: "4.5.6" });
		}).toThrow(/Expected compatibility package lock/);
	});
});

test("writeCompatDiagnostics writes the lock when present and the failure text", () => {
	withTempDir("compat-diagnostics-", (temp) => {
		const sourceDir = join(temp, "source");
		const artifactDir = join(temp, "artifacts");
		mkdirSync(sourceDir);
		writeFileSync(join(sourceDir, "package-lock.json"), '{"lockfileVersion":3}\n');

		writeCompatDiagnostics(artifactDir, sourceDir, new Error("lane failed"));

		expect(existsSync(join(artifactDir, "package-lock.json"))).toBe(true);
		expect(readFileSync(join(artifactDir, "failure.txt"), "utf8")).toContain("lane failed");
	});
});

test("writeCompatDiagnostics tolerates a copy without a package lock", () => {
	withTempDir("compat-diagnostics-no-lock-", (temp) => {
		const sourceDir = join(temp, "source");
		const artifactDir = join(temp, "artifacts");
		mkdirSync(sourceDir);

		writeCompatDiagnostics(artifactDir, sourceDir, "boom");

		expect(existsSync(join(artifactDir, "package-lock.json"))).toBe(false);
		expect(readFileSync(join(artifactDir, "failure.txt"), "utf8")).toBe("boom");
	});
});

test("writeCompatGraph records the installed graph the lane judged", () => {
	withTempDir("compat-artifact-graph-", (temp) => {
		const artifactDir = join(temp, "artifacts");

		writeCompatGraph(artifactDir, { name: "synthetic-install", dependencies: {} });

		expect(JSON.parse(readFileSync(join(artifactDir, "dependency-graph.json"), "utf8"))).toStrictEqual({
			name: "synthetic-install",
			dependencies: {},
		});
	});
});

test("writeCompatGraph does nothing when artifacts are disabled", () => {
	withTempDir("compat-artifact-graph-disabled-", (temp) => {
		writeCompatGraph(undefined, { name: "synthetic-install" });
		expect(existsSync(join(temp, "artifacts"))).toBe(false);
	});
});
