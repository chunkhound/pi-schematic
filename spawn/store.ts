/**
 * Child session store: every child of a persisted parent is a real session file under
 * `<parentSessionDir>/spawn/`. Files are never deleted and never created by a resume.
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { isMutant } from "./mutant.js";

/** Same value as SPAWN_STORE_DIRNAME in the conformance adapter contract. */
const SPAWN_STORE_DIRNAME = "spawn";

/** Pi's own session id rule: alphanumerics plus `-_.`, starting and ending alphanumeric. No separators, no traversal. */
const CHILD_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

export function isChildId(id: string): boolean {
	return CHILD_ID_PATTERN.test(id);
}

function spawnStoreDir(parentSessionDir: string): string {
	return join(parentSessionDir, SPAWN_STORE_DIRNAME);
}

/** A new persisted child session; pi names its file `<timestamp>_<id>.jsonl`. */
export function createChildSession(parentSessionDir: string, cwd: string): SessionManager {
	return SessionManager.create(cwd, spawnStoreDir(parentSessionDir));
}

export type ChildFileCheck = { ok: true; file: string } | { ok: false; reason: "outside" | "missing" };

function isInside(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

const HEADER_READ_BYTES = 64 * 1024;

/** The `id` of a session file's header line, or undefined when the first line is not a session header. */
function readHeaderId(file: string): string | undefined {
	const fd = openSync(file, "r");
	try {
		const buffer = Buffer.alloc(HEADER_READ_BYTES);
		const read = readSync(fd, buffer, 0, HEADER_READ_BYTES, 0);
		const firstLine = buffer.subarray(0, read).toString("utf8").split("\n", 1)[0];
		const header: unknown = JSON.parse(firstLine);
		if (typeof header !== "object" || header === null || Reflect.get(header, "type") !== "session") {
			return undefined;
		}
		const id: unknown = Reflect.get(header, "id");
		return typeof id === "string" ? id : undefined;
	} catch {
		return undefined;
	} finally {
		closeSync(fd);
	}
}

/**
 * A recorded child file must be the requested child's own regular file inside this parent's store: the path is
 * checked lexically and by its canonical (symlink-free) location, and the session header must carry the requested
 * id, so a substituted or linked artifact is refused before pi opens it. A missing file is reported as such because
 * pi would create a blank session for a missing path.
 */
export function checkChildFile(parentSessionDir: string, file: string, childId: string): ChildFileCheck {
	const root = resolve(spawnStoreDir(parentSessionDir));
	const resolved = resolve(file);
	if (!isInside(root, resolved)) {
		return { ok: false, reason: "outside" };
	}
	if (!existsSync(resolved)) {
		return isMutant("M1") ? { ok: true, file: resolved } : { ok: false, reason: "missing" };
	}
	try {
		const real = realpathSync(resolved);
		if (!isInside(realpathSync(root), real) || !statSync(real).isFile() || readHeaderId(real) !== childId) {
			return { ok: false, reason: "outside" };
		}
		return { ok: true, file: real };
	} catch {
		return { ok: false, reason: "outside" };
	}
}

/** Reopens an existing child file. Callers run checkChildFile first. */
export function openChildSession(parentSessionDir: string, file: string, cwd: string): SessionManager {
	return SessionManager.open(file, spawnStoreDir(parentSessionDir), cwd);
}

/** M2 and M13 test switches only: normal production paths never remove child artifacts. */
export function removeChildOnSuccess(file: string | undefined): void {
	if ((isMutant("M2") || isMutant("M13")) && file !== undefined) {
		rmSync(file, { force: true });
	}
}

/** Custom entry type of the settled marker in a child's own session file (custom entries never reach the LLM context). */
const SETTLED_CUSTOM_TYPE = "pi-schematic-spawn-settled";

export type SettledState = "succeeded" | "terminal";

/**
 * Marks the child file as settled for good: the child succeeded or ended terminally. The file is shared by every
 * branch and fork of the parent session, so unlike the parent's ledger this survives /tree and /fork back to before
 * the event. Best effort: the ledger stays the primary record, and a failed marker write must not change the result.
 */
export function markChildSettled(manager: SessionManager, state: SettledState): void {
	try {
		manager.appendCustomEntry(SETTLED_CUSTOM_TYPE, { state, ts: Date.now() });
	} catch {
		// Best effort, see above.
	}
}

/** The settled state recorded in a child's session file, if any. An unreadable file reads as not settled. */
export function readChildSettled(file: string): SettledState | undefined {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
	let settled: SettledState | undefined;
	for (const line of text.split("\n")) {
		if (!line.includes(SETTLED_CUSTOM_TYPE)) {
			continue;
		}
		try {
			const entry: unknown = JSON.parse(line);
			if (typeof entry !== "object" || entry === null || Reflect.get(entry, "customType") !== SETTLED_CUSTOM_TYPE) {
				continue;
			}
			const data: unknown = Reflect.get(entry, "data");
			const state: unknown = typeof data === "object" && data !== null ? Reflect.get(data, "state") : undefined;
			if (state === "succeeded") {
				return "succeeded";
			}
			if (state === "terminal") {
				settled = "terminal";
			}
		} catch {
			// A damaged line carries no marker.
		}
	}
	return settled;
}
