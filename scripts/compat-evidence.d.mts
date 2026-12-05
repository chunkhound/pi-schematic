/** Writes the installed graph into artifactDir as dependency-graph.json; does nothing without an artifactDir. */
export declare function writeCompatGraph(artifactDir: string | undefined, graph: unknown): void;

/** Writes the package lock and versions.txt into artifactDir; does nothing without an artifactDir. */
export declare function writeCompatArtifacts(artifactDir: string | undefined, sourceDir: string, versions: { piVersion: string; typeboxVersion: string }): void;

/** Writes the package lock, when present, and failure.txt into artifactDir; does nothing without an artifactDir. */
export declare function writeCompatDiagnostics(artifactDir: string | undefined, sourceDir: string, error: unknown): void;

export {};
