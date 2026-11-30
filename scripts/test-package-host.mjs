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

// Loads the packed extension next to an ordinary observer extension, starts one SDK session and
// requires the session-start facts on the real pi.events bus: deeply frozen, contract version 1,
// the session's own ID, and no content.
export const EVENT_SMOKE_SOURCE = `
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
const cwd = process.cwd();
const agentDir = join(cwd, "agent");
const extensionPath = join(cwd, "node_modules", "@chunkhound", "pi-schematic", "index.ts");
const observed = [];
const frozen = (value) => typeof value !== "object" || value === null || (Object.isFrozen(value) && Object.values(value).every(frozen));
const observer = (pi) => {
  for (const channel of ["schematic:notebook", "schematic:model_groups_loaded"]) {
    pi.events.on(channel, (data) => { observed.push({ channel, frozen: frozen(data), payload: JSON.parse(JSON.stringify(data)) }); });
  }
};
const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, additionalExtensionPaths: [extensionPath], extensionFactories: [observer], noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
await loader.reload();
const loaded = loader.getExtensions();
if (loaded.errors.length > 0) throw new Error(JSON.stringify(loaded.errors));
const { session } = await createAgentSession({ cwd, agentDir, resourceLoader: loader, settingsManager, sessionManager: SessionManager.inMemory(cwd) });
try {
  await session.bindExtensions({});
  const sessionId = session.sessionManager.getSessionId();
  const rebuilt = observed.filter(({ channel, payload }) => channel === "schematic:notebook" && payload.op === "rebuilt");
  if (rebuilt.length !== 1 || rebuilt[0].payload.rebuildCause !== "session_start") throw new Error("expected one rebuilt/session_start fact: " + JSON.stringify(observed));
  const groupsLoaded = observed.filter(({ channel }) => channel === "schematic:model_groups_loaded");
  if (groupsLoaded.length !== 1 || groupsLoaded[0].payload.groupCount !== 0) throw new Error("expected one empty Model Groups load fact: " + JSON.stringify(observed));
  for (const { channel, frozen: isFrozen, payload } of observed) {
    if (!isFrozen || payload.v !== 1 || !Number.isInteger(payload.ts) || payload.sessionId !== sessionId) throw new Error(channel + " payload breaks the contract: " + JSON.stringify(payload));
  }
  process.stdout.write("observed " + observed.map(({ channel }) => channel).join(", ") + "\\n");
} finally {
  session.dispose();
}
`;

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

		// Public events: the type-only subpath from the packed tarball, and observation on the real bus.
		writeFileSync(join(host, "consumer.ts"), CONSUMER_TYPES_SOURCE);
		for (const settings of CONSUMER_MODULE_SETTINGS) {
			writeFileSync(
				join(host, "tsconfig.json"),
				`${JSON.stringify({ compilerOptions: { ...settings, strict: true, noEmit: true, skipLibCheck: false, types: [] }, files: ["consumer.ts"] }, null, 2)}\n`,
			);
			runChecked(process.execPath, [repoTypeScriptCompiler(root), "-p", "."], { cwd: host });
		}
		writeFileSync(join(host, "events-smoke.mjs"), EVENT_SMOKE_SOURCE);
		mkdirSync(join(host, "agent"), { recursive: true });
		// Model Groups and prompts resolve from PI_CODING_AGENT_DIR: an empty one, never the user's.
		runChecked(process.execPath, ["events-smoke.mjs"], { cwd: host, env: { ...process.env, PI_CODING_AGENT_DIR: join(host, "agent"), PI_OFFLINE: "1" } });
		writeCompatArtifacts(artifactDir, host, {
			piVersion: latestPi.piVersion,
			typeboxVersion: latestPi.typeboxVersion,
		});
		process.stdout.write(
			`Packed latest Pi ${latestPi.piVersion} (typebox ${latestPi.typeboxVersion}) host smoke passed with host-provided peers, the type-only events subpath and event observation.\n`,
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
