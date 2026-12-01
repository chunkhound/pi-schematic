// Minimal zero-dependency JSON Schema (draft 2020-12 subset) validator.
import { isRecord } from "./guards.js";

type Schema = Record<string, unknown>;

function typeOf(value: unknown): string {
	if (value === null) {
		return "null";
	}
	if (Array.isArray(value)) {
		return "array";
	}
	if (Number.isInteger(value)) {
		return "integer";
	}
	return typeof value;
}
function typeMatches(want: string, value: unknown): boolean {
	const type = typeOf(value);
	return want === type || (want === "number" && type === "integer");
}
function resolveRef(root: Schema, ref: string): Schema {
	if (!ref.startsWith("#/")) {
		throw new Error(`unsupported $ref ${ref}`);
	}
	let current: unknown = root;
	for (const part of ref.slice(2).split("/")) {
		if (!isRecord(current)) {
			throw new Error(`unresolvable $ref ${ref}`);
		}
		current = current[part];
	}
	if (!isRecord(current)) {
		throw new Error(`unresolvable $ref ${ref}`);
	}
	return current;
}
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const strings = (value: unknown): string[] => (Array.isArray(value) && value.every((item) => typeof item === "string") ? value : []);

function check(root: Schema, schema: Schema, value: unknown, path: string, errors: string[]): void {
	const ref = schema.$ref;
	if (typeof ref === "string") {
		check(root, resolveRef(root, ref), value, path, errors);
		return;
	}
	const anyOf = schema.anyOf;
	if (Array.isArray(anyOf)) {
		const attempts: string[][] = [];
		for (const sub of anyOf) {
			if (!isRecord(sub)) {
				continue;
			}
			const attempt: string[] = [];
			check(root, sub, value, path, attempt);
			if (attempt.length === 0) {
				return;
			}
			attempts.push(attempt);
		}
		const best = attempts.sort((a, b) => a.length - b.length)[0];
		errors.push(`${path}: matches none of ${attempts.length} alternatives; closest: ${best.join("; ")}`);
		return;
	}
	const schemaType = schema.type;
	if (typeof schemaType === "string" || Array.isArray(schemaType)) {
		const types = typeof schemaType === "string" ? [schemaType] : strings(schemaType);
		if (!types.some((type) => typeMatches(type, value))) {
			errors.push(`${path}: expected ${types.join("|")}, got ${typeOf(value)}`);
			return;
		}
	}
	if (schema.const !== undefined && !same(schema.const, value)) {
		errors.push(`${path}: must equal ${JSON.stringify(schema.const)}`);
	}
	const enumeration = schema.enum;
	if (Array.isArray(enumeration) && !enumeration.some((entry) => same(entry, value))) {
		errors.push(`${path}: must be one of ${JSON.stringify(enumeration)}, got ${JSON.stringify(value)}`);
	}
	if (typeof value === "string") {
		if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) {
			errors.push(`${path}: ${JSON.stringify(value)} does not match /${schema.pattern}/`);
		}
		if (typeof schema.minLength === "number" && value.length < schema.minLength) {
			errors.push(`${path}: shorter than ${schema.minLength}`);
		}
	}
	if (typeof value === "number" && typeof schema.minimum === "number" && value < schema.minimum) {
		errors.push(`${path}: ${value} < minimum ${schema.minimum}`);
	}
	if (Array.isArray(value)) {
		if (typeof schema.minItems === "number" && value.length < schema.minItems) {
			errors.push(`${path}: needs at least ${schema.minItems} items`);
		}
		const items = schema.items;
		if (isRecord(items)) {
			value.forEach((item, index) => {
				check(root, items, item, `${path}[${index}]`, errors);
			});
		}
	}
	if (isRecord(value)) {
		const keys = Object.keys(value);
		if (typeof schema.minProperties === "number" && keys.length < schema.minProperties) {
			errors.push(`${path}: needs at least ${schema.minProperties} properties`);
		}
		if (typeof schema.maxProperties === "number" && keys.length > schema.maxProperties) {
			errors.push(`${path}: allows at most ${schema.maxProperties} properties, has ${JSON.stringify(keys)}`);
		}
		for (const required of strings(schema.required)) {
			if (!(required in value)) {
				errors.push(`${path}: missing required "${required}"`);
			}
		}
		const properties = isRecord(schema.properties) ? schema.properties : {};
		for (const key of keys) {
			const property = properties[key];
			if (isRecord(property)) {
				check(root, property, value[key], `${path}.${key}`, errors);
			} else if (schema.additionalProperties === false) {
				errors.push(`${path}: unknown property "${key}"`);
			} else if (isRecord(schema.additionalProperties)) {
				check(root, schema.additionalProperties, value[key], `${path}.${key}`, errors);
			}
		}
	}
}

/** Returns a list of human-readable violations (empty when valid). */
export function validateAgainstSchema(schema: Schema, value: unknown): string[] {
	const errors: string[] = [];
	check(schema, schema, value, "$", errors);
	return errors;
}
