import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createCompatCopy, prepareCompatCopy } from "./compat/environment.mjs";
import { writeCompatArtifacts, writeCompatDiagnostics } from "./compat/evidence.mjs";
import { assertNoNestedPeers, readHostGraph } from "./compat/host-contract.mjs";
import { packEntry, runNpmWithRetry } from "./compat/npm.mjs";
import { PI_PEER_PACKAGES, TYPEBOX } from "./compat/packages.mjs";
import { latestPiDependencies, resolveLatestPi } from "./compat/release.mjs";
import { repoRootFromScript, runChecked } from "./compat/runtime.mjs";

const isMain = import.meta.url === pathToFileURL(process.argv[1] ?? "").href;

async function main() {
	const root = repoRootFromScript(import.meta.url);
	const artifactDir = process.env.COMPAT_ARTIFACT_DIR;
	const { temp, copy } = createCompatCopy(root, "pi-schematic-host-");
	const host = join(temp, "host");
	const hostPackages = [...PI_PEER_PACKAGES, TYPEBOX];
	let tarball;

	try {
		prepareCompatCopy(copy);

		const packStdout = (await runNpmWithRetry(copy, ["pack", "--json", "--ignore-scripts"], { capture: true })).stdout;
		tarball = join(copy, packEntry(packStdout).filename);
		const latestPi = await resolveLatestPi(copy);
		mkdirSync(host, { recursive: true });
		writeFileSync(
			join(host, "package.json"),
			`${JSON.stringify(
				{
					name: "pi-schematic-package-host",
					private: true,
					type: "module",
					dependencies: {
						...latestPiDependencies(latestPi),
						"@chunkhound/pi-schematic": `file:${tarball}`,
					},
				},
				null,
				2,
			)}\n`,
		);
		await runNpmWithRetry(host, ["install", "--ignore-scripts"]);
		await readHostGraph(host, hostPackages);
		assertNoNestedPeers(host, hostPackages);

		writeFileSync(
			join(host, "smoke.mjs"),
			`
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
const extensionPath = join(process.cwd(), "node_modules", "@chunkhound", "pi-schematic", "index.ts");
const loader = new DefaultResourceLoader({
  cwd: process.cwd(),
  agentDir: join(process.cwd(), "agent"),
  additionalExtensionPaths: [extensionPath],
});
await loader.reload();
const loaded = loader.getExtensions();
if (loaded.errors.length > 0) throw new Error(JSON.stringify(loaded.errors));
if (loaded.extensions.length !== 1) throw new Error("packed extension did not load");
`,
		);
		runChecked(process.execPath, ["smoke.mjs"], { cwd: host });
		writeCompatArtifacts(artifactDir, host, {
			piVersion: latestPi.piVersion,
			typeboxVersion: latestPi.typeboxVersion,
		});
		process.stdout.write(`Packed latest Pi ${latestPi.piVersion} host smoke passed with host-provided peers.\n`);
	} catch (error) {
		writeCompatDiagnostics(artifactDir, host, error);
		throw error;
	} finally {
		if (tarball) {
			rmSync(tarball, { force: true });
		}
		rmSync(temp, { recursive: true, force: true });
	}
}

if (isMain) {
	await main();
}
