/** The generated pi-events/v1 channel JSON Schemas (scripts/generate-event-schemas.mjs). */

/** The JSON Schema dialect every generated file pins as `$schema`. */
export declare const SCHEMA_DIALECT: string;

/** The `$id` prefix of the generated files: the contract directory on the main branch. */
export declare const SCHEMA_ID_BASE: string;

/** A JSON copy of `schema` with its keywords in the generator's fixed order. */
export declare function canonicalSchema(value: unknown, inProperties?: boolean): unknown;

/** Every generated schema file: its path relative to the repository root and its exact text. */
export declare function generateEventSchemas(root?: string): Promise<{ path: string; text: string }[]>;
