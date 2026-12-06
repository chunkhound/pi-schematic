/** Package.json of the installed pi-coding-agent; test module resolution uses its directory as the parent. */
export declare const piManifestPath: string;

/** Packages pi loads itself; the single source of truth for the shared package names. */
export declare const PI_SHARED_PACKAGE_NAMES: readonly string[];

/** Matches each shared package name and any subpath of it. */
export declare const PI_SHARED_PACKAGES: RegExp;

/** The canonical file URL for `path`; the one spelling every resolver must emit. */
export declare function canonicalFileUrl(path: string): string;
