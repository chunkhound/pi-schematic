// The pi-events/v1 channel schemas have one source, event-schemas.ts (TypeBox). The checked-in
// JSON Schemas under contracts/pi-events/v1/schemas/ are generated from it and must not drift;
// they are what the conformance oracle and non-TypeScript consumers read. The payload types in
// event-types.ts are `Static<>` of the same schemas (tests/typecheck/public-events-consumer.ts
// holds the compile-time negative controls).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Compile } from "typebox/compile";
import { describe, expect, test } from "vitest";
import { SCHEMATIC_EVENT_SCHEMAS } from "../../event-schemas.js";
import { generateEventSchemas, SCHEMA_DIALECT, SCHEMA_ID_BASE } from "../../scripts/generate-event-schemas.mjs";
import { REPO_ROOT } from "../paths.js";

const CONTRACT_DIR = join(REPO_ROOT, "contracts", "pi-events", "v1");
const manifest: unknown = JSON.parse(readFileSync(join(CONTRACT_DIR, "manifest.json"), "utf8"));

function manifestSchemaFiles(): Record<string, string> {
	if (typeof manifest !== "object" || manifest === null || !("channels" in manifest) || typeof manifest.channels !== "object" || manifest.channels === null) {
		throw new Error("manifest.json has no channels");
	}
	return Object.fromEntries(
		Object.entries(manifest.channels).map(([channel, entry]: [string, unknown]) => {
			const schema = typeof entry === "object" && entry !== null && "schema" in entry ? entry.schema : undefined;
			if (typeof schema !== "string") {
				throw new Error(`${channel} has no schema file`);
			}
			return [channel, schema];
		}),
	);
}

describe("generated event schemas", () => {
	test("every checked-in channel schema equals what event-schemas.ts generates (run npm run generate:event-schemas)", async () => {
		const generated = await generateEventSchemas();
		expect(generated.map(({ path }) => path.split("\\").join("/")).sort()).toStrictEqual(
			Object.values(manifestSchemaFiles())
				.map((file) => `contracts/pi-events/v1/${file}`)
				.sort(),
		);
		for (const { path, text } of generated) {
			expect(readFileSync(join(REPO_ROOT, path), "utf8"), path).toBe(text);
		}
	});

	test("each file pins the draft 2020-12 dialect and its stable $id, and every channel has a TypeBox source", () => {
		const files = manifestSchemaFiles();
		expect(Object.keys(SCHEMATIC_EVENT_SCHEMAS).sort()).toStrictEqual(Object.keys(files).sort());
		for (const [channel, file] of Object.entries(files)) {
			const schema: unknown = JSON.parse(readFileSync(join(CONTRACT_DIR, file), "utf8"));
			expect(schema, channel).toMatchObject({ $schema: SCHEMA_DIALECT, $id: `${SCHEMA_ID_BASE}${file}`, title: channel });
		}
	});

	test("the package ships the manifest and schemas, and none of the manifest's repository-only artifacts", () => {
		const pkg: unknown = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
		const files: unknown[] = typeof pkg === "object" && pkg !== null && "files" in pkg && Array.isArray(pkg.files) ? pkg.files : [];
		expect(files).toEqual(
			expect.arrayContaining(["contracts/pi-events/v1/manifest.json", "contracts/pi-events/v1/schemas/", "docs/contracts/pi-events-v1.md"]),
		);
		expect(files.filter((file) => typeof file === "string" && file.startsWith("contracts/")).sort()).toStrictEqual([
			"contracts/pi-events/v1/manifest.json",
			"contracts/pi-events/v1/schemas/",
		]);
		expect(manifest).toMatchObject({
			repositoryOnly: ["fixture.schema.json", "fixtures", "coverage.json", "assertions.md", "adapter-protocol.md"],
			fixtureSchema: "fixture.schema.json",
			fixtureRoot: "fixtures",
			coverage: "coverage.json",
		});
	});

	test("every variant is a closed object over the common fields", () => {
		for (const [channel, file] of Object.entries(manifestSchemaFiles())) {
			const schema: unknown = JSON.parse(readFileSync(join(CONTRACT_DIR, file), "utf8"));
			const variants: unknown[] = typeof schema === "object" && schema !== null && "oneOf" in schema && Array.isArray(schema.oneOf) ? schema.oneOf : [];
			expect(variants.length, channel).toBeGreaterThan(0);
			for (const variant of variants) {
				expect(variant, channel).toMatchObject({ type: "object", additionalProperties: false });
				const required = typeof variant === "object" && variant !== null && "required" in variant ? variant.required : undefined;
				expect(Array.isArray(required) ? required.slice(0, 3) : required, channel).toStrictEqual(["v", "ts", "sessionId"]);
			}
		}
	});
});

// The verdicts the generated JSON gives on the contract's decisive shapes, checked by the same
// JSON Schema compiler as the oracle (the corpus and the oracle negative controls cover the rest).
describe("generated schema verdicts", () => {
	const validators = new Map(
		Object.entries(manifestSchemaFiles()).map(([channel, file]) => {
			const schema: unknown = JSON.parse(readFileSync(join(CONTRACT_DIR, file), "utf8"));
			if (typeof schema !== "object" || schema === null) {
				throw new Error(`${file} is not a schema object`);
			}
			return [channel, Compile(schema)];
		}),
	);
	const check = (channel: string, payload: unknown): boolean => {
		const validator = validators.get(channel);
		if (validator === undefined) {
			throw new Error(`no validator for ${channel}`);
		}
		return validator.Check(payload);
	};
	const BASE = { v: 1, ts: 1_767_225_600_000, sessionId: "s" };
	const REFUSED = { ...BASE, phase: "refused", toolCallId: "c", handoffId: null, readonly: false, refuseReason: "not_alone" };
	const STAGED = {
		...BASE,
		phase: "staged",
		toolCallId: "c",
		handoffId: "h",
		readonly: false,
		contextTokens: 1,
		contextPercent: null,
		instructionBytes: 1,
		contextBytes: 0,
		discardRequested: 0,
		notebookPages: 0,
		topicSet: false,
	};
	const ATTEMPT = {
		...BASE,
		spawnId: "sp",
		attempt: 1,
		childSessionId: null,
		route: { status: "inherited" },
		thinkingRequested: "low",
		thinkingEffective: "low",
		constraintKeys: ["modalities"],
		promptBytes: 1,
		toolCount: 1,
		notebookPages: 0,
		readonly: false,
		liveChildren: 1,
	};

	test.each<[string, string, unknown, boolean]>([
		["a model-triggered staged handoff", "schematic:handoff", { ...STAGED, trigger: "model", instructionSource: "model" }, true],
		[
			"a requested staged handoff with attempts",
			"schematic:handoff",
			{ ...STAGED, trigger: "requested", instructionSource: "human", enforcementAttempts: 0 },
			true,
		],
		["a human instruction with a model trigger", "schematic:handoff", { ...REFUSED, trigger: "model", instructionSource: "human" }, false],
		["a requested staged handoff without attempts", "schematic:handoff", { ...STAGED, trigger: "requested", instructionSource: "model" }, false],
		["attempts with a model trigger", "schematic:handoff", { ...STAGED, trigger: "model", instructionSource: "model", enforcementAttempts: 0 }, false],
		["attempts on a refusal", "schematic:handoff", { ...REFUSED, trigger: "requested", instructionSource: "model", enforcementAttempts: 0 }, false],
		["a requested refusal", "schematic:handoff", { ...REFUSED, trigger: "requested", instructionSource: "human" }, true],
		[
			"a route on a thinking-only applied fact",
			"schematic:frontmatter",
			{ ...BASE, kind: "skill", outcome: "applied", fields: ["thinking"], route: { status: "explicit-model", provider: "p", modelId: "m" } },
			false,
		],
		["a thinking-only applied fact", "schematic:frontmatter", { ...BASE, kind: "skill", outcome: "applied", fields: ["thinking"] }, true],
		[
			"a selection fact with its route",
			"schematic:frontmatter",
			{ ...BASE, kind: "skill", outcome: "applied", fields: ["model"], route: { status: "explicit-model", provider: "p", modelId: "m" } },
			true,
		],
		["fields out of canonical order", "schematic:frontmatter", { ...BASE, kind: "skill", outcome: "blocked_streaming", fields: ["thinking", "model"] }, false],
		["an attempt start", "schematic:spawn_attempt_start", ATTEMPT, true],
		["a duplicate constraint key", "schematic:spawn_attempt_start", { ...ATTEMPT, constraintKeys: ["modalities", "modalities"] }, false],
	])("%s", (_name, channel, payload, valid) => {
		expect(check(channel, payload)).toBe(valid);
	});
});
