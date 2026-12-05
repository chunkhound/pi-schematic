import type { SpawnSyncReturns } from "node:child_process";
import type { RunCheckedOptions } from "./script-runtime.mjs";

interface NpmInvocationOptions {
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	execPath?: string;
}

type NpmOptions = RunCheckedOptions & NpmInvocationOptions;

interface RetryOptions {
	retries?: number;
	baseMs?: number;
}

/** True when npm_execpath points to a real npm CLI JS file. */
export declare function isValidNpmExecpath(npmExecpath: string | undefined): boolean;

/** Shell-free npm command and arguments, including for Windows' npm.cmd installations. */
export declare function npmInvocation(args: string[], options?: NpmInvocationOptions): { command: string; args: string[] };

/** Runs npm in cwd through runChecked. */
export declare function runNpm(cwd: string, args: string[], options: NpmOptions & { capture: true }): SpawnSyncReturns<string>;
export declare function runNpm(cwd: string, args: string[], options?: NpmOptions & { capture?: false }): SpawnSyncReturns<null>;

/** runNpm retried with exponential backoff; rejects with the last failure once the retries run out. */
export declare function runNpmWithRetry(
	cwd: string,
	args: string[],
	options: NpmOptions & { capture: true },
	retryOptions?: RetryOptions,
): Promise<SpawnSyncReturns<string>>;
export declare function runNpmWithRetry(
	cwd: string,
	args: string[],
	options?: NpmOptions & { capture?: false },
	retryOptions?: RetryOptions,
): Promise<SpawnSyncReturns<null>>;

/** Parsed `npm view --json` output: undefined for empty output, a one-element array unwrapped. */
export declare function parseNpmViewValue(stdout: string): unknown;

/** The single entry of `npm pack --json` output, in the array or the object form. */
export declare function packEntry(stdout: string): { filename: string; [key: string]: unknown };

/** The installed graph of a tree root, from `npm ls --all --json`. */
export declare function readInstalledGraph(cwd: string): Promise<unknown>;

export {};
