// Payload probes shared by both lanes' transport recorders and observer behaviors: the
// deterministic recording bus (bus.ts) and the real-host observer extension
// (tests/e2e/real-host-events-observer.ts), which pi loads inside the real pi process. So this
// module imports nothing but the import-free protocol types: no pi runtime, no test framework,
// and it never writes to stdout or stderr.

import { isJson, type Json } from "./protocol.js";

function isObjectLike(value: unknown): value is object {
	return typeof value === "object" && value !== null;
}

/** A JSON snapshot of `value`, or the string "<unserializable>" when it cannot be serialized. */
export function snapshot(value: unknown): Json {
	try {
		const text = JSON.stringify(value) as string | undefined;
		const parsed: unknown = text === undefined ? null : JSON.parse(text);
		return isJson(parsed) ? parsed : "<unserializable>";
	} catch {
		return "<unserializable>";
	}
}

/** JSON-pointer paths of the objects and arrays in `value` that are not frozen ("/" is the root). */
export function unfrozenPaths(value: unknown, path = "", out: string[] = []): string[] {
	if (!isObjectLike(value)) {
		return out;
	}
	if (!Object.isFrozen(value)) {
		out.push(path === "" ? "/" : path);
	}
	for (const [key, item] of Object.entries(value)) {
		unfrozenPaths(item, `${path}/${key}`, out);
	}
	return out;
}

/** Every object and array in `value` with its JSON-pointer path ("" is the root). */
export function containersOf(value: unknown, path = "", out: [string, object][] = []): [string, object][] {
	if (!isObjectLike(value)) {
		return out;
	}
	out.push([path, value]);
	for (const [key, item] of Object.entries(value)) {
		containersOf(item, `${path}/${key}`, out);
	}
	return out;
}

/** Try to change `target` in place; true when the change took effect. Frozen objects throw in strict mode or ignore it. */
export function attemptMutation(target: object): boolean {
	const before = JSON.stringify(target);
	try {
		if (Array.isArray(target)) {
			const items: unknown[] = target;
			items.push("mutated");
		} else {
			Reflect.set(target, "__mutated", true);
			for (const key of Object.keys(target)) {
				Reflect.set(target, key, "mutated");
			}
		}
	} catch {
		// A frozen payload throws in strict mode; the comparison decides.
	}
	return JSON.stringify(target) !== before;
}
