import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	createCompatCopy,
	latestPiDependencies,
	packEntry,
	prepareCompatCopy,
	resolveLatestPi,
	writeCompatArtifacts,
	writeCompatDiagnostics,
} from "./compat-fixture.mjs";
import { repoRootFromScript, runChecked, runNpmWithRetry } from "./compat-process.mjs";

const isMain = import.meta.url === pathToFileURL(process.argv[1] ?? "").href;

// A consumer of the type-only public event surface, compiled against the packed tarball: the
// `@chunkhound/pi-schematic/events` subpath must resolve to declarations with no runtime import.
export const CONSUMER_TYPES_SOURCE = `import type { SchematicEventChannel, SchematicEventMap } from "@chunkhound/pi-schematic/events";
const channel: SchematicEventChannel = "schematic:spawn_end";
function describe(event: SchematicEventMap["schematic:spawn_end"]): string {
  return event.outcome === "rejected" ? \`rejected:\${event.errorKind}\` : \`\${event.outcome}:\${event.attempts}\`;
}
// @ts-expect-error a channel outside the contract is not a SchematicEventChannel
const wrong: SchematicEventChannel = "schematic:not-a-channel";
type Refused = Extract<SchematicEventMap["schematic:handoff"], { phase: "refused" }>;
const base = { v: 1, ts: 0, sessionId: null, phase: "refused", toolCallId: "c", handoffId: null, readonly: false, refuseReason: "not_alone" } as const;
const requested: Refused = { ...base, trigger: "requested", instructionSource: "human" };
// @ts-expect-error a human instruction implies a requested trigger
const humanModel: Refused = { ...base, trigger: "model", instructionSource: "human" };
export { channel, describe, humanModel, requested, wrong };
`;

/** Module settings a consumer may compile the type-only subpath with; each must resolve it. */
export const CONSUMER_MODULE_SETTINGS = [
	{ module: "nodenext", moduleResolution: "nodenext" },
	{ module: "node16", moduleResolution: "node16" },
	{ module: "esnext", moduleResolution: "bundler" },
];

/** The repository's own TypeScript compiler (a devDependency), as its package.json declares the bin. */
function repoTypeScriptCompiler(root) {
	const manifest = JSON.parse(readFileSync(join(root, "node_modules", "typescript", "package.json"), "utf8"));
	const bin = typeof manifest.bin === "string" ? manifest.bin : Object.values(manifest.bin ?? {})[0];
	if (typeof bin !== "string") {
		throw new Error("The repository's typescript devDependency declares no compiler bin");
	}
	return join(root, "node_modules", "typescript", bin);
}

async function main() {
	const root = repoRootFromScript(import.meta.url);
	const artifactDir = process.env.COMPAT_ARTIFACT_DIR;
	const { temp, copy } = createCompatCopy(root, "pi-schematic-host-");
	const host = join(temp, "host");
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
		const graph = JSON.parse(
			(
				await runNpmWithRetry(
					host,
					["ls", "--json", "@chunkhound/pi-schematic", "@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui", "typebox"],
					{ capture: true },
				)
			).stdout,
		);
		const extension = graph.dependencies?.["@chunkhound/pi-schematic"];
		if (!extension) {
			throw new Error("Packed extension is missing from host graph");
		}
		for (const name of ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui", "typebox"]) {
			const nested = join(host, "node_modules", "@chunkhound", "pi-schematic", "node_modules", ...name.split("/"), "package.json");
			if (existsSync(nested)) {
				throw new Error(`Packed extension owns nested peer ${name}`);
			}
		}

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

		// Public events: the type-only subpath from the packed tarball.
		writeFileSync(join(host, "consumer.ts"), CONSUMER_TYPES_SOURCE);
		for (const settings of CONSUMER_MODULE_SETTINGS) {
			writeFileSync(
				join(host, "tsconfig.json"),
				`${JSON.stringify({ compilerOptions: { ...settings, strict: true, noEmit: true, skipLibCheck: false, types: [] }, files: ["consumer.ts"] }, null, 2)}\n`,
			);
			runChecked(process.execPath, [repoTypeScriptCompiler(root), "-p", "."], { cwd: host });
		}
		writeCompatArtifacts(artifactDir, host, {
			piVersion: latestPi.piVersion,
			typeboxVersion: latestPi.typeboxVersion,
		});
		process.stdout.write(
			`Packed latest Pi ${latestPi.piVersion} (typebox ${latestPi.typeboxVersion}) host smoke passed with host-provided peers and the type-only events subpath.\n`,
		);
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
