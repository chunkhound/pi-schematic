/** Copies the repository into a new temp directory, without .git, caches, coverage and node_modules. */
export declare function createCompatCopy(root: string, prefix: string): { temp: string; copy: string };

/** Drops the copy's prepare script; the committed package-lock.json stays as the basis. */
export declare function prepareCompatCopy(copy: string): void;

export {};
