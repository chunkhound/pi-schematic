/** The one version every occurrence of the named packages has in an `npm ls --all --json` graph; throws otherwise. */
export declare function assertSynchronizedPackageVersions(graph: unknown, packageNames: readonly string[]): string;

/** Asserts the synchronized Pi set and TypeBox equal the requested pin and returns them; throws otherwise. */
export declare function assertPinnedVersions(
	graph: unknown,
	versions: { piVersion: string; typeboxVersion: string },
): {
	piVersion: string;
	typeboxVersion: string;
};

export {};
