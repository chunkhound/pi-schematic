// Shared real-pi CLI test harness helpers. This module deliberately imports neither Vitest nor pi runtime code.
import { ChildProcess } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { delimiter, dirname, resolve } from "node:path";
import type { RpcClient } from "@earendil-works/pi-coding-agent";
import { piManifestPath } from "../pi-packages.mjs";

const manifest: unknown = JSON.parse(readFileSync(piManifestPath, "utf8"));
const bins = typeof manifest === "object" && manifest !== null && "bin" in manifest ? manifest.bin : undefined;
const bin = typeof bins === "object" && bins !== null && "pi" in bins ? bins.pi : undefined;
if (typeof bin !== "string") {
	throw new Error(`No string bin.pi in pi's manifest at ${piManifestPath}.`);
}

/** Absolute path to pi's CLI executable, as declared by pi's package manifest. */
export const PI_CLI_PATH = resolve(dirname(piManifestPath), bin);

/** Put the current Node executable's directory first, preserving the test environment's PATH. */
export function piPathEnv(): Record<string, string> {
	const key = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH");
	if (key === undefined) {
		throw new Error("No PATH variable in the test environment");
	}
	const current = process.env[key];
	return { [key]: current !== undefined && current !== "" ? `${dirname(process.execPath)}${delimiter}${current}` : dirname(process.execPath) };
}

/** Isolation switches required by real-pi test harnesses. */
export const PI_ISOLATION_ARGS = ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve", "--offline"];

/** Fail clearly when an expected extension command did not load. */
export async function assertExtensionCommands(client: RpcClient, required: readonly string[]): Promise<void> {
	const names = new Set((await client.getCommands()).filter((command) => command.source === "extension").map((command) => command.name));
	const missing = required.filter((name) => !names.has(name));
	if (missing.length > 0) {
		throw new Error(`pi started without extension commands ${missing.join(", ")}. Stderr: ${client.getStderr()}`);
	}
}

/** Remove an isolated temporary test root, retrying transient Windows file locks. */
export function removeTempRoot(root: string): void {
	rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** pi's RpcClient does not expose its child process publicly; centralize and guard that private access. */
export function rpcChildProcess(client: RpcClient): ChildProcess {
	const process: unknown = Reflect.get(client, "process");
	if (!(process instanceof ChildProcess)) {
		throw new Error("pi RpcClient changed? expected its private process field to be a ChildProcess");
	}
	return process;
}
