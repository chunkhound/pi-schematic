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

/** The fields of a persisted session entry a content-free branch view reads. */
export interface BranchEntryLike {
	type: string;
	customType?: string;
	details?: unknown;
}

/** Whether `entry` is one of the extension and boundary entries a branch view keeps (no messages or host bookkeeping). */
export function isBranchViewEntry(entry: BranchEntryLike): boolean {
	return entry.type === "custom" || entry.type === "custom_message" || entry.type === "compaction";
}

/**
 * The content-free view of one persisted branch entry both lanes report as `host.branch`
 * (adapter-protocol.md §5): its type, custom type and details (handoff joins). The real-host
 * observer's per-delivery `delivery.<seq>.branch` reduces the same view to `handoffId`
 * (`deliveryBranchView`), since a delivery-time snapshot only needs the join.
 */
export function branchEntryView(entry: BranchEntryLike): { type: string; customType?: string; details?: unknown } {
	const customType = entry.type === "custom" || entry.type === "custom_message" ? entry.customType : undefined;
	const details: unknown = entry.type === "compaction" || entry.type === "custom_message" ? entry.details : undefined;
	return { type: entry.type, ...(customType === undefined ? {} : { customType }), ...(details === undefined ? {} : { details }) };
}

/** `branchEntryView` with its details reduced to their `handoffId` join, as the real-host observer logs it per delivery. */
export function deliveryBranchView(entry: BranchEntryLike): { type: string; customType?: string; handoffId?: string } {
	const { details, ...view } = branchEntryView(entry);
	const handoffId =
		typeof details === "object" && details !== null && "handoffId" in details && typeof details.handoffId === "string" ? details.handoffId : undefined;
	return { ...view, ...(handoffId === undefined ? {} : { handoffId }) };
}

/** Context usage as a fixture declares it and the host reports it to `ctx.getContextUsage()`. */
export interface FixtureContextUsage {
	tokens: number | null;
	percent: number | null;
	contextWindow: number;
}

/**
 * A fixture's context usage (`given.contextUsage`, `setContextUsage`'s `usage`): null, or an object
 * with all of `tokens` and `percent` (number or null) and `contextWindow` (number). Anything else
 * throws, naming `where`, instead of being coerced to a default.
 */
export function fixtureContextUsage(value: unknown, where: string): FixtureContextUsage | null {
	if (value === null) {
		return null;
	}
	const isNumberOrNull = (item: unknown): item is number | null => item === null || (typeof item === "number" && Number.isFinite(item));
	if (typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`${where} must be null or an object, got ${JSON.stringify(value)}`);
	}
	const { tokens, percent, contextWindow, ...extra }: Record<string, unknown> = { ...value };
	if (
		!isNumberOrNull(tokens) ||
		!isNumberOrNull(percent) ||
		typeof contextWindow !== "number" ||
		!Number.isFinite(contextWindow) ||
		Object.keys(extra).length > 0
	) {
		throw new Error(`${where} must be { tokens: number | null, percent: number | null, contextWindow: number }, got ${JSON.stringify(value)}`);
	}
	return { tokens, percent, contextWindow };
}
