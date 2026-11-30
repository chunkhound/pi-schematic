import {
	copyFileSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { runNpmWithRetry } from "./compat-process.mjs";

// 3 direct Pi peers for host lane; current lane sync-asserts 4 (PI_SYNC_PACKAGES adds pi-agent-core transitively).
// Keep distinct — don't unify.
const PI_PACKAGES = ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"];

export function createCompatCopy(root, prefix) {
	const temp = mkdtempSync(join(tmpdir(), prefix));
	const copy = join(temp, "source");
	cpSync(root, copy, {
		recursive: true,
		filter: (source) => ![".git", ".cache", "coverage", "node_modules", "openspec"].includes(basename(source)),
	});
	return { temp, copy };
}

export function prepareCompatCopy(copy) {
	// The committed package-lock.json is kept: it is the stable basis the derived
	// tree is built from (exact Pi pins overlaid on top). See build-compat-tree.mjs.
	const packagePath = join(copy, "package.json");
	const packageJson = JSON.parse(readFileSync(packagePath, "utf8"));
	if (packageJson.scripts) {
		delete packageJson.scripts.prepare;
	}
	writeFileSync(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);
}

// `npm view --json` prints empty stdout and exits 0 for an undeclared field, and
// npm 12 wraps a single value in a one-element array.
export function parseNpmViewValue(stdout) {
	if (!stdout.trim()) {
		return undefined;
	}
	let value;
	try {
		value = JSON.parse(stdout);
	} catch (cause) {
		throw new Error(`Unexpected npm view --json output: ${JSON.stringify(stdout)}`, { cause });
	}
	return Array.isArray(value) && value.length === 1 ? value[0] : value;
}

// npm before 12 returns `npm pack --json` as an array; npm 12 as an object keyed by package name.
export function packEntry(stdout) {
	let packJson;
	try {
		packJson = JSON.parse(stdout);
	} catch (cause) {
		throw new Error(`Unexpected npm pack --json output: ${JSON.stringify(stdout)}`, { cause });
	}
	let entry;
	if (Array.isArray(packJson) && packJson.length === 1) {
		entry = packJson[0];
	} else if (packJson && typeof packJson === "object" && Object.keys(packJson).length === 1) {
		entry = Object.values(packJson)[0];
	}
	if (typeof entry?.filename !== "string" || !entry.filename) {
		throw new Error(`Unexpected npm pack --json output: ${JSON.stringify(stdout)}`);
	}
	return entry;
}

/** Resolve one current Pi release and the exact TypeBox version it requires. */
export async function resolveLatestPi(copy, options = {}) {
	const piStdout = (await runNpmWithRetry(copy, ["view", "@earendil-works/pi-coding-agent@latest", "version", "--json"], { ...options, capture: true })).stdout;
	const piVersion = parseNpmViewValue(piStdout);
	if (typeof piVersion !== "string" || !piVersion) {
		throw new Error(`Latest Pi coding-agent did not declare a usable version: ${JSON.stringify(piStdout)}`);
	}
	const typeboxStdout = (
		await runNpmWithRetry(copy, ["view", `@earendil-works/pi-coding-agent@${piVersion}`, "dependencies.typebox", "--json"], { ...options, capture: true })
	).stdout;
	const typeboxVersion = parseNpmViewValue(typeboxStdout);
	if (typeof typeboxVersion !== "string" || !typeboxVersion) {
		throw new Error(`Pi coding-agent ${piVersion} did not declare a usable TypeBox version: ${JSON.stringify(typeboxStdout)}`);
	}
	return { piVersion, typeboxVersion };
}

/**
 * The versions pinned by the workflow's resolve-latest-pi job. Fail closed: the
 * lanes never resolve the live registry themselves, so a missing pin is a wiring
 * bug and must fail loudly rather than silently re-resolve.
 * @returns {{ piVersion: string, typeboxVersion: string }}
 */
export function resolvePinnedLatestPi() {
	const piVersion = process.env.COMPAT_PI_VERSION;
	const typeboxVersion = process.env.COMPAT_TYPEBOX_VERSION;
	if (!piVersion && !typeboxVersion) {
		throw new Error("COMPAT_PI_VERSION and COMPAT_TYPEBOX_VERSION must be set; the resolve-latest-pi job supplies them");
	}
	if (!piVersion || !typeboxVersion) {
		throw new Error("Set both COMPAT_PI_VERSION and COMPAT_TYPEBOX_VERSION to pin the latest Pi versions");
	}
	return { piVersion, typeboxVersion };
}

export function latestPiDependencies({ piVersion, typeboxVersion }) {
	return Object.fromEntries([...PI_PACKAGES.map((name) => [name, piVersion]), ["typebox", typeboxVersion]]);
}

/** The Pi packages whose installed versions must be synchronized to the resolved pin. */
export const PI_SYNC_PACKAGES = ["@earendil-works/pi-agent-core", "@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"];

/**
 * npm arguments that overlay the exact Pi pins on the copy's committed lockfile.
 * agent-core moves with the other Pi packages, or the floor pin stays top-level
 * and the latest coding-agent nests its own exact agent-core copy.
 */
function derivedInstallArgs({ piVersion, typeboxVersion }) {
	return [
		"install",
		"--ignore-scripts",
		"--save-dev",
		"--save-exact",
		...Object.entries(latestPiDependencies({ piVersion, typeboxVersion })).map(([name, version]) => `${name}@${version}`),
		`@earendil-works/pi-agent-core@${piVersion}`,
	];
}

/** Install the derived tree: exact Pi pins overlaid on the committed lockfile. */
export async function installDerivedTree(copy, versions) {
	await runNpmWithRetry(copy, derivedInstallArgs(versions));
}

/** Parse `npm ls --all --json` for the copy; throws if npm cannot emit JSON. */
export async function readInstalledGraph(copy) {
	const { stdout } = await runNpmWithRetry(copy, ["ls", "--all", "--json"], { capture: true });
	return JSON.parse(stdout);
}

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
		const st = lstatSync(linkPath);
		if (!st.isSymbolicLink()) {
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
		const newTarget = relative(binDir, join(nodeModulesDir, remainder));
		rmSync(linkPath);
		symlinkSync(newTarget, linkPath);
	}
}

/**
 * Stage the built tree (package.json + package-lock.json + node_modules) into treeDir.
 * This is the cache/artifact payload; consumers apply it to a clean copy instead of installing.
 */
export function stageCompatTree(treeDir, copy) {
	mkdirSync(treeDir, { recursive: true });
	copyFileSync(join(copy, "package.json"), join(treeDir, "package.json"));
	copyFileSync(join(copy, "package-lock.json"), join(treeDir, "package-lock.json"));
	cpSync(join(copy, "node_modules"), join(treeDir, "node_modules"), { recursive: true, force: true });
	relativizeBinSymlinks(join(treeDir, "node_modules"));
}

/** Apply a staged tree onto a prepared copy: the consumer never installs. */
export function applyStagedTree(copy, treeDir) {
	copyFileSync(join(treeDir, "package.json"), join(copy, "package.json"));
	copyFileSync(join(treeDir, "package-lock.json"), join(copy, "package-lock.json"));
	cpSync(join(treeDir, "node_modules"), join(copy, "node_modules"), { recursive: true, force: true });
}

function copyCompatPackageLock(artifactDir, sourceDir, required = false) {
	const packageLock = join(sourceDir, "package-lock.json");
	if (!existsSync(packageLock)) {
		if (required) {
			throw new Error(`Expected compatibility package lock at ${packageLock}`);
		}
		return;
	}
	copyFileSync(packageLock, join(artifactDir, "package-lock.json"));
}

/** Write successful compatibility artifacts if configured. */
export function writeCompatArtifacts(artifactDir, sourceDir, { piVersion, typeboxVersion }) {
	if (!artifactDir) {
		return;
	}
	mkdirSync(artifactDir, { recursive: true });
	copyCompatPackageLock(artifactDir, sourceDir, true);
	writeFileSync(join(artifactDir, "versions.txt"), `pi=${piVersion}\ntypebox=${typeboxVersion}\nnode=${process.version}\n`);
}

/** Write failure diagnostics to artifact directory if configured. */
export function writeCompatDiagnostics(artifactDir, sourceDir, error) {
	if (!artifactDir) {
		return;
	}
	mkdirSync(artifactDir, { recursive: true });
	copyCompatPackageLock(artifactDir, sourceDir);
	writeFileSync(join(artifactDir, "failure.txt"), String(error));
}
