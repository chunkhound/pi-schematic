/** Package.json of the installed pi-coding-agent; test module resolution uses its directory as the parent. */
export declare const piManifestPath: string;

/** Packages pi loads itself, so the extension must share pi's instances of them. */
export declare const PI_SHARED_PACKAGES: RegExp;

/** The canonical file URL for `path`; the one spelling every resolver must emit. */
export declare function canonicalFileUrl(path: string): string;
