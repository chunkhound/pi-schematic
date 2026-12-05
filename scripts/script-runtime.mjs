import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Bounded context: script runtime.
 *
 * Ubiquitous language
 *  - repository root: the directory that holds ./scripts, resolved from the running
 *    script's import.meta.url. Native paths need no decoding, so spaces and Windows
 *    drive letters survive.
 *  - checked run: a child process that must exit 0. A launch error, a signal or a
 *    non-zero status fails with the invocation and the bounded captured output.
 *
 * This context starts processes and locates the repository. It knows no npm argument
 * and no Pi version.
 */

/** Resolve the repository root from a script under ./scripts. */
export function repoRootFromScript(importMetaUrl) {
	return resolve(dirname(fileURLToPath(importMetaUrl)), "..");
}

function formatInvocation(command, args) {
	return [command, ...args].map((value) => JSON.stringify(value)).join(" ");
}

// Keep CI logs bounded; failure.txt receives the same truncated diagnostics.
function truncateOutput(value, limit = 8192) {
	if (!value) {
		return "";
	}
	return value.length > limit ? `${value.slice(0, limit)}\n… [truncated ${value.length - limit} chars]` : value;
}

/** Run a subprocess and fail with launch/status/signal and captured-output context. */
export function runChecked(command, args, options = {}) {
	const { cwd, capture = false, env = process.env } = options;
	const result = spawnSync(command, args, {
		cwd,
		env,
		encoding: "utf8",
		stdio: capture ? "pipe" : "inherit",
	});
	if (result.error || result.signal || result.status !== 0) {
		const diagnostics = [
			`invocation: ${formatInvocation(command, args)}`,
			`cwd: ${cwd ?? process.cwd()}`,
			`error.stack: ${result.error?.stack ?? "none"}`,
			`status: ${String(result.status)}`,
			`signal: ${String(result.signal)}`,
			`stdout:\n${truncateOutput(result.stdout ?? "")}`,
			`stderr:\n${truncateOutput(result.stderr ?? "")}`,
		].join("\n");
		throw new Error(diagnostics);
	}
	return result;
}
