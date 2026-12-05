/** Makes a tree root relocatable and writes it to treeDir as a staged tree. */
export declare function stageCompatTree(treeDir: string, copy: string): void;

/** Applies a staged tree onto a prepared copy; the consumer never installs. */
export declare function applyStagedTree(copy: string, treeDir: string): void;

export {};
