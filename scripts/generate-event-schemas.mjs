// Generates the pi-events/v1 channel JSON Schemas (contracts/pi-events/v1/schemas/*.json) from
// their TypeBox source, event-schemas.ts. The checked-in files are the portable contract artifact
// the conformance oracle and non-TypeScript consumers read; tests/unit/event-schemas.test.ts fails
// when they differ from what this script generates.
//
// Each file gets the pinned draft 2020-12 `$schema` and its stable raw GitHub `$id`, a fixed
// keyword order (TypeBox's insertion order for property names) and the repository's prettier
// formatting, so the output is byte-for-byte deterministic.
//
//   node scripts/generate-event-schemas.mjs           write the files
//   node scripts/generate-event-schemas.mjs --check   exit 1 if a checked-in file differs

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { format, resolveConfig } from "prettier";
import { SCHEMATIC_EVENT_SCHEMAS } from "../event-schemas.ts";
import { repoRootFromScript } from "./compat-process.mjs";

const ROOT = repoRootFromScript(import.meta.url);

export const SCHEMA_DIALECT = "https://json-schema.org/draft/2020-12/schema";
export const SCHEMA_ID_BASE = "https://raw.githubusercontent.com/chunkhound/pi-schematic/main/contracts/pi-events/v1/";

// Annotations first, then the assertions of each keyword family; an unlisted keyword follows in
// alphabetical order. Property names under `properties` keep their declared order.
const KEY_ORDER = [
	"$schema",
	"$id",
	"title",
	"description",
	"$comment",
	"type",
	"const",
	"enum",
	"minimum",
	"minLength",
	"items",
	"uniqueItems",
	"required",
	"properties",
	"additionalProperties",
	"anyOf",
	"oneOf",
];

function rank(key) {
	const index = KEY_ORDER.indexOf(key);
	return index === -1 ? KEY_ORDER.length : index;
}

/** A JSON copy of `schema` with keywords in KEY_ORDER (TypeBox's non-enumerable markers are dropped). */
export function canonicalSchema(value, inProperties = false) {
	if (Array.isArray(value)) {
		return value.map((item) => canonicalSchema(item));
	}
	if (typeof value !== "object" || value === null) {
		return value;
	}
	const keys = Object.keys(value);
	if (!inProperties) {
		keys.sort((left, right) => rank(left) - rank(right) || (rank(left) === KEY_ORDER.length ? left.localeCompare(right) : 0));
	}
	return Object.fromEntries(keys.map((key) => [key, canonicalSchema(value[key], !inProperties && key === "properties")]));
}

/** The manifest's schema file (relative to the contract directory) of every channel. */
function schemaFiles(contractDir) {
	const manifest = JSON.parse(readFileSync(join(contractDir, "manifest.json"), "utf8"));
	const files = Object.entries(manifest.channels).map(([channel, entry]) => [channel, entry.schema]);
	const declared = Object.keys(SCHEMATIC_EVENT_SCHEMAS).sort();
	const listed = files.map(([channel]) => channel).sort();
	if (JSON.stringify(declared) !== JSON.stringify(listed)) {
		throw new Error(`manifest.json channels ${listed.join(", ")} differ from event-schemas.ts channels ${declared.join(", ")}`);
	}
	return files;
}

/** Every generated schema file: its path relative to the repository root and its exact text. */
export async function generateEventSchemas(root = ROOT) {
	const contractDir = join(root, "contracts", "pi-events", "v1");
	const generated = [];
	for (const [channel, file] of schemaFiles(contractDir)) {
		const path = join(contractDir, file);
		const document = canonicalSchema({ $schema: SCHEMA_DIALECT, $id: `${SCHEMA_ID_BASE}${file}`, ...SCHEMATIC_EVENT_SCHEMAS[channel] });
		const options = (await resolveConfig(path)) ?? {};
		const text = await format(JSON.stringify(document, null, 2), { ...options, filepath: path });
		generated.push({ path: join("contracts", "pi-events", "v1", file), text });
	}
	return generated;
}

async function main() {
	const { values } = parseArgs({ args: process.argv.slice(2), options: { check: { type: "boolean" } }, strict: true, allowPositionals: false });
	const drifted = [];
	for (const { path, text } of await generateEventSchemas()) {
		const absolute = join(ROOT, path);
		let current;
		try {
			current = readFileSync(absolute, "utf8");
		} catch {
			current = undefined;
		}
		if (current === text) {
			continue;
		}
		if (values.check) {
			drifted.push(path);
		} else {
			writeFileSync(absolute, text);
			process.stdout.write(`wrote ${path}\n`);
		}
	}
	if (drifted.length > 0) {
		process.stderr.write(`Generated event schemas differ from the checked-in files: ${drifted.join(", ")}\nRun npm run generate:event-schemas.\n`);
		process.exitCode = 1;
	}
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	await main();
}
