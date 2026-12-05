import type { SpawnSyncReturns } from "node:child_process";

interface RunCheckedOptions {
	cwd?: string;
	capture?: boolean;
	env?: NodeJS.ProcessEnv;
}

/** Repository root for a script under ./scripts, from the script's import.meta.url. */
export declare function repoRootFromScript(importMetaUrl: string): string;

/** Runs a subprocess and throws with its invocation, status, signal and captured output when it fails; only a captured run returns its output. */
export declare function runChecked(command: string, args: string[], options: RunCheckedOptions & { capture: true }): SpawnSyncReturns<string>;
export declare function runChecked(command: string, args: string[], options?: RunCheckedOptions & { capture?: false }): SpawnSyncReturns<null>;

export {};
