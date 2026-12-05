interface PiVersions {
	piVersion: string;
	typeboxVersion: string;
}

/** The current Pi release and the exact TypeBox version it requires, looked up through npm. */
export declare function resolveLatestPi(
	copy: string,
	options?: { cwd?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; execPath?: string },
): Promise<PiVersions>;

/**
 * Versions pinned by the workflow's resolve-latest-pi job via COMPAT_PI_VERSION and
 * COMPAT_TYPEBOX_VERSION. Fails closed: throws when either pin is unset, because
 * lanes never resolve the live registry themselves.
 */
export declare function resolvePinnedLatestPi(): PiVersions;

/** Dependency versions for the Pi peer set and TypeBox, keyed by package name. */
export declare function latestPiDependencies(versions: PiVersions): Record<string, string>;

export {};
