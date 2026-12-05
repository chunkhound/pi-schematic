/** Makes a tree root relocatable and writes it to treeDir as a staged tree. */
export declare function stageCompatTree(copy: string, treeDir: string): void;

/** Applies a staged tree from treeDir onto a prepared copy; the consumer never installs. */
export declare function applyStagedTree(copy: string, treeDir: string): void;

export {};
