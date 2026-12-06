// pi-coding-agent ships its own copies of the pi packages and of typebox, and loads those copies
// at runtime. Resolving a specifier with pi's package.json as its parent gives the extension the
// same copies, so it shares pi's module-level state (registries, keybindings) and checks schemas
// with the typebox pi itself uses. This is not a copy of pi's own resolution: pi additionally maps
// some entries, such as pi-ai's `/compat` entry, which the extension needs only when it imports
// that entry itself.

import { realpathSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { pathToFileURL } from "node:url";

const PI_PACKAGE = "@earendil-works/pi-coding-agent";

/** Package.json of the installed pi-coding-agent; test module resolution uses its directory as the parent. */
export const piManifestPath = findPackageJSON(PI_PACKAGE, import.meta.url);
if (piManifestPath === undefined) {
	throw new Error(`Cannot find the package.json of ${PI_PACKAGE}`);
}

/**
 * Packages pi loads itself, so the extension must share pi's instances of them. This list is the
 * single source of truth for the shared package names; the resolving regex and Vitest's inline list
 * both derive from it so they cannot drift apart.
 */
export const PI_SHARED_PACKAGE_NAMES = [
	"@earendil-works/pi-ai",
	"@earendil-works/pi-tui",
	"@earendil-works/pi-agent-core",
	"@earendil-works/pi-schema",
	"typebox",
];

/** Matches each shared package name and any subpath of it. */
export const PI_SHARED_PACKAGES = new RegExp(`^(?:${PI_SHARED_PACKAGE_NAMES.join("|")})(?:/.*)?$`);

/**
 * The canonical filesystem spelling of `path`. Uses the native realpath (which on
 * Windows expands 8.3 short names) and normalizes the drive letter case, so every
 * resolver emits the same string for the same physical file. Node's ESM cache keys
 * modules by their exact URL string; on case-insensitive filesystems two spellings
 * of one file become two module instances, so identity must be enforced here.
 */
function canonicalFilePath(path) {
	let resolved = path;
	try {
		resolved = realpathSync.native(path);
	} catch {
		// The file may not exist yet; keep the input path as the canonical form.
	}
	if (process.platform === "win32") {
		if (/^[a-zA-Z]:/.test(resolved)) {
			resolved = resolved[0].toUpperCase() + resolved.slice(1);
		}
		resolved = resolved.replaceAll("\\", "/");
	}
	return resolved;
}

/** The canonical file URL for `path`; the one spelling every resolver must emit. */
export function canonicalFileUrl(path) {
	return pathToFileURL(canonicalFilePath(path)).href;
}
