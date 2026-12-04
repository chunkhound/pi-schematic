import { access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { canonicalFileUrl, PI_SHARED_PACKAGES, piManifestPath } from "./pi-packages.mjs";

const PI_MANIFEST_URL = canonicalFileUrl(piManifestPath);

// pi-coding-agent ships its own copies of these packages, and its nested pi packages import those
// copies. Resolving with pi's manifest as the parent gives the extension the same instances.
// Canonicalizing the returned URL keeps the spelling identical to the one the vitest plugin and the
// canonical loader emit, so every resolver agrees on a single module URL per package.
export async function resolve(specifier, context, defaultResolve) {
	if (PI_SHARED_PACKAGES.test(specifier)) {
		const result = await defaultResolve(specifier, { ...context, parentURL: PI_MANIFEST_URL }, defaultResolve);
		if (result.url?.startsWith("file:")) {
			return { ...result, url: canonicalFileUrl(fileURLToPath(result.url)) };
		}
		return result;
	}

	if ((specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js") && context.parentURL) {
		const parentPath = fileURLToPath(context.parentURL);
		const tsPath = path.resolve(path.dirname(parentPath), specifier.slice(0, -3) + ".ts");
		try {
			await access(tsPath);
			return defaultResolve(canonicalFileUrl(tsPath), context, defaultResolve);
		} catch {
			// fall through
		}
	}

	return defaultResolve(specifier, context, defaultResolve);
}
