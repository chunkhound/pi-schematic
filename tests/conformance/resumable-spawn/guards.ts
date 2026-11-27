// Type guards shared by the conformance harness. Vitest-free: mutants-cli runs the runner outside Vitest.

/** Whether `value` is a plain object (not null, not an array). */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The harness's one trusted cast, for data whose shape another check already guarantees (the scenario
 * schema validator, or a key taken from the object itself). It does no runtime check of its own.
 */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller names the shape it already validated
export function trusted<T>(value: unknown): T {
	// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- callers pass data validated elsewhere (see doc comment)
	return value as T;
}
