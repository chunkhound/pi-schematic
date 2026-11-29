import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	createCompatCopy,
	latestPiDependencies,
	prepareCompatCopy,
	resolvePinnedLatestPi,
	writeCompatArtifacts,
	writeCompatDiagnostics,
} from "./compat-fixture.mjs";
import { repoRootFromScript, runChecked, runNpmWithRetry } from "./compat-process.mjs";
import { assertSynchronizedPackageVersions } from "./dependency-graph-assertions.mjs";

const ROOT = repoRootFromScript(import.meta.url);
const PI_SYNC_PACKAGES = ["@earendil-works/pi-agent-core", "@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"];

// The unit tests the compat lane runs in the Vitest unit project.
export const COMPAT_UNIT_FILES = [
	"tests/unit/spawn-runtime-compatibility.test.ts",
	"tests/unit/spawn-lifecycle.test.ts",
	"tests/unit/spawn-event.test.ts",
	"tests/unit/spawn-render.test.ts",
	"tests/unit/frontmatter-cache.test.ts",
	"tests/unit/spawn.test.ts",
	"tests/unit/readonly-spawn.test.ts",
	"tests/unit/model-group-frontmatter.test.ts",
	"tests/unit/model-groups-crud.test.ts",
	"tests/unit/model-groups-integration.test.ts",
	"tests/unit/handoff.test.ts",
	"tests/unit/handoff-boundary-session.test.ts",
	"tests/unit/notebook.test.ts",
	"tests/unit/prompt-sections.test.ts",
	"tests/unit/readonly-frontmatter.test.ts",
	"tests/unit/readonly-mode.test.ts",
	"tests/unit/system-prompt.test.ts",
	"tests/unit/compat-process.test.ts",
	"tests/unit/dependency-graph-assertions.test.ts",
	"tests/unit/module-evaluation-order.test.ts",
	"tests/unit/pi-module-identity.test.ts",
	"tests/unit/test-host.test.ts",
];

// Vitest ignores a file filter that matches no file when another filter matches, so a listed file
// that does not exist, or that the unit project does not include, would silently not run while the
// lane passes. The unit project runs `tests/unit/**/*.test.ts`. The check compares the paths as
// written, so each entry is a normalized path relative to the repository root, whatever the working
// directory.
export function assertCompatTestFiles(files) {
	const missing = files.filter((file) => !existsSync(join(ROOT, file)));
	if (missing.length > 0) {
		throw new Error(`The compat lane lists test files that do not exist: ${missing.join(", ")}`);
	}
	const outside = files.filter((file) => !(file.startsWith("tests/unit/") && file.endsWith(".test.ts")));
	if (outside.length > 0) {
		throw new Error(`The compat lane lists test files outside the unit project: ${outside.join(", ")}`);
	}
}

const isMain = import.meta.url === pathToFileURL(process.argv[1] ?? "").href;

// Cache decisions are invisible on a passing run, so mirror them into the
// diagnostics artifact as well as stdout.
function reportCacheEvent(artifactDir, message) {
	const line = `[compat-cache] ${message}`;
	process.stdout.write(`${line}\n`);
	if (artifactDir) {
		mkdirSync(artifactDir, { recursive: true });
		appendFileSync(join(artifactDir, "cache-log.txt"), `${line}\n`);
	}
}

function truncate(value, limit = 4000) {
	const text = String(value);
	return text.length > limit ? `${text.slice(0, limit)}\n… [truncated ${text.length - limit} chars]` : text;
}

// A rejected replay is not a lane failure (the fresh install follows), so the
// reason only belongs in diagnostics.
function reportCacheFallback(artifactDir, error) {
	const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
	reportCacheEvent(artifactDir, `replay rejected; falling back to a fresh install\n${truncate(detail)}`);
}

async function main() {
	assertCompatTestFiles(COMPAT_UNIT_FILES);
	const artifactDir = process.env.COMPAT_ARTIFACT_DIR;
	const { temp, copy } = createCompatCopy(ROOT, "pi-schematic-current-");

	try {
		prepareCompatCopy(copy);

		const latestPi = resolvePinnedLatestPi();
		// WHY: agent-core is an exact devDependency, so it must move with the other Pi packages here, or
		// the floor pin stays top-level and the latest coding-agent nests its own exact agent-core copy.
		// On a lockfile-cache hit, `npm ci` replays an already-resolved tree for this exact Pi pin
		// instead of re-resolving; a stale or mismatched cached tree falls back to the fresh install
		// below, so a bad cache can fail loudly but never pass the lane silently.
		const lockCacheDir = process.env.COMPAT_LOCKFILE_CACHE;
		const pristinePackageJson = readFileSync(join(copy, "package.json"));
		let graph;
		let installedFromCache = false;
		if (!lockCacheDir) {
			reportCacheEvent(artifactDir, "COMPAT_LOCKFILE_CACHE is unset; using a fresh install");
		} else {
			const cachedLock = join(lockCacheDir, "package-lock.json");
			const cachedPackageJson = join(lockCacheDir, "package.json");
			if (!existsSync(cachedLock) || !existsSync(cachedPackageJson)) {
				reportCacheEvent(artifactDir, `no cached tree at ${lockCacheDir}; using a fresh install`);
			} else {
				reportCacheEvent(artifactDir, `replaying cached tree from ${lockCacheDir}`);
				try {
					copyFileSync(cachedLock, join(copy, "package-lock.json"));
					copyFileSync(cachedPackageJson, join(copy, "package.json"));
					await runNpmWithRetry(copy, ["ci", "--ignore-scripts"]);
					// `npm ls` exits non-zero on an ELSPROBLEMS tree, and a retry cannot change
					// that verdict, so the validation runs without retries.
					graph = JSON.parse((await runNpmWithRetry(copy, ["ls", "--all", "--json"], { capture: true }, { retries: 0 })).stdout);
					installedFromCache = true;
					reportCacheEvent(artifactDir, `replayed the cached install tree for pi ${latestPi.piVersion}`);
				} catch (error) {
					// A stale or mismatched cached tree: restore the pristine copy and fall back
					// to the fresh install, so a bad cache can fail loudly but never pass silently.
					// Drop the partial node_modules from the failed replay first, so the fresh install
					// starts from the same clean slate as an uncached run.
					reportCacheFallback(artifactDir, error);
					writeFileSync(join(copy, "package.json"), pristinePackageJson);
					rmSync(join(copy, "package-lock.json"), { force: true });
					rmSync(join(copy, "node_modules"), { recursive: true, force: true });
				}
			}
		}
		if (!installedFromCache) {
			await runNpmWithRetry(copy, [
				"install",
				"--ignore-scripts",
				"--save-dev",
				"--save-exact",
				...Object.entries(latestPiDependencies(latestPi)).map(([name, version]) => `${name}@${version}`),
				`@earendil-works/pi-agent-core@${latestPi.piVersion}`,
			]);
			graph = JSON.parse((await runNpmWithRetry(copy, ["ls", "--all", "--json"], { capture: true })).stdout);
			if (lockCacheDir) {
				mkdirSync(lockCacheDir, { recursive: true });
				copyFileSync(join(copy, "package.json"), join(lockCacheDir, "package.json"));
				copyFileSync(join(copy, "package-lock.json"), join(lockCacheDir, "package-lock.json"));
				reportCacheEvent(artifactDir, `saved the install tree to ${lockCacheDir}`);
			}
		}
		if (artifactDir) {
			mkdirSync(artifactDir, { recursive: true });
			writeFileSync(join(artifactDir, "dependency-graph.json"), JSON.stringify(graph, null, 2));
		}
		const piVersion = assertSynchronizedPackageVersions(graph, PI_SYNC_PACKAGES);
		assertSynchronizedPackageVersions(graph, ["typebox"]);

		await runNpmWithRetry(copy, ["run", "typecheck"]);
		await runNpmWithRetry(copy, ["exec", "audit-ci", "--", "--config", "audit-ci.jsonc"]);
		runChecked(process.execPath, ["./node_modules/vitest/vitest.mjs", "run", "--project", "unit", ...COMPAT_UNIT_FILES], { cwd: copy });
		runChecked(process.execPath, ["./node_modules/vitest/vitest.mjs", "run", "--project", "e2e"], { cwd: copy });
		writeCompatArtifacts(artifactDir, copy, { piVersion, typeboxVersion: latestPi.typeboxVersion });
		process.stdout.write(`Current synchronized Pi compatibility passed at ${piVersion}.\n`);
	} catch (error) {
		writeCompatDiagnostics(artifactDir, copy, error);
		throw error;
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}

if (isMain) {
	await main();
}
