/**
 * Spawn ledger: custom entries in the PARENT session, folded from the active branch.
 * Entries carry only ids, paths and dispositions; they never enter model context.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SpawnDisposition } from "./disposition.js";

/** Same value as SPAWN_LEDGER_CUSTOM_TYPE in the conformance adapter contract. */
const SPAWN_LEDGER_CUSTOM_TYPE = "pi-schematic-spawn";

type SpawnLedgerEvent = "started" | "resumed" | "succeeded" | "failed" | "acknowledged";

interface SpawnLedgerEntry {
	childId: string;
	file: string;
	toolCallId: string;
	ts: number;
	event: SpawnLedgerEvent;
	disposition?: SpawnDisposition;
	reason?: string;
}

/** What the active branch says about one child. */
export interface ChildRecord {
	childId: string;
	/** Absolute path recorded by the first `started` event. */
	file: string;
	events: SpawnLedgerEntry[];
	/** The latest event that is not an acknowledgement. */
	latest: SpawnLedgerEntry;
	/** True when an `acknowledged` event follows the latest `failed` event. */
	acknowledged: boolean;
}

const EVENTS: readonly string[] = ["started", "resumed", "succeeded", "failed", "acknowledged"];
const DISPOSITIONS: readonly string[] = ["resumeEligible", "remediationRequired", "terminal"];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isEvent(value: unknown): value is SpawnLedgerEvent {
	return typeof value === "string" && EVENTS.includes(value);
}

function isDisposition(value: unknown): value is SpawnDisposition {
	return typeof value === "string" && DISPOSITIONS.includes(value);
}

function toLedgerEntry(data: unknown): SpawnLedgerEntry | undefined {
	if (!isRecord(data)) {
		return undefined;
	}
	const { childId, file, toolCallId, ts, event, disposition, reason } = data;
	if (typeof childId !== "string" || !isEvent(event)) {
		return undefined;
	}
	return {
		childId,
		file: typeof file === "string" ? file : "",
		toolCallId: typeof toolCallId === "string" ? toolCallId : "",
		ts: typeof ts === "number" ? ts : 0,
		event,
		...(isDisposition(disposition) ? { disposition } : {}),
		...(typeof reason === "string" ? { reason } : {}),
	};
}

/** The part of a session entry the ledger reads. */
interface BranchEntry {
	type: string;
	customType?: string;
	data?: unknown;
}

/** What the ledger needs of a session manager. */
export interface BranchSource {
	getBranch(): readonly BranchEntry[];
}

/** A session manager that can also list every entry of the session file, on all branches. */
export interface EntrySource extends BranchSource {
	getEntries(): readonly BranchEntry[];
}

/** Folds the ledger entries of one branch (root to leaf) into one record per child, in first-seen order. */
export function foldLedger(branch: readonly BranchEntry[]): Map<string, ChildRecord> {
	const records = new Map<string, ChildRecord>();
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== SPAWN_LEDGER_CUSTOM_TYPE) {
			continue;
		}
		const parsed = toLedgerEntry(entry.data);
		if (parsed === undefined) {
			continue;
		}
		// The records are owned by this fold, so each event is appended in place: the fold stays linear.
		const previous = records.get(parsed.childId);
		if (parsed.event === "acknowledged") {
			if (previous !== undefined) {
				previous.events.push(parsed);
				previous.acknowledged = true;
			}
			continue;
		}
		if (previous === undefined) {
			records.set(parsed.childId, { childId: parsed.childId, file: parsed.file, events: [parsed], latest: parsed, acknowledged: false });
			continue;
		}
		previous.events.push(parsed);
		previous.latest = parsed;
		if (previous.file === "") {
			previous.file = parsed.file;
		}
		if (parsed.event === "failed") {
			previous.acknowledged = false;
		}
	}
	return records;
}

/** Ledger of the session's active branch. */
export function readLedger(sessionManager: BranchSource): Map<string, ChildRecord> {
	return foldLedger(sessionManager.getBranch());
}

/**
 * Whether any branch of the session ever settled the child for good. The child's session file is shared by
 * all branches (and append-only), so a /tree or /fork back to before `succeeded` or `failed:terminal` must not
 * make the child resumable again, even though the active-branch ledger no longer shows it (D5).
 */
export function settledOnAnyBranch(sessionManager: EntrySource, childId: string): "succeeded" | "terminal" | undefined {
	let settled: "succeeded" | "terminal" | undefined;
	for (const entry of sessionManager.getEntries()) {
		if (entry.type !== "custom" || entry.customType !== SPAWN_LEDGER_CUSTOM_TYPE) {
			continue;
		}
		const parsed = toLedgerEntry(entry.data);
		if (parsed?.childId !== childId) {
			continue;
		}
		if (parsed.event === "succeeded") {
			return "succeeded";
		}
		if (parsed.event === "failed" && parsed.disposition === "terminal") {
			settled = "terminal";
		}
	}
	return settled;
}

export interface LedgerWriter {
	append(entry: Omit<SpawnLedgerEntry, "ts">): void;
}

/** pi's error for a handle that outlived its session (see ExtensionRuntime.invalidate). */
const STALE_HANDLE_ERROR = /extension ctx is stale/i;

function isStaleHandleError(error: unknown): boolean {
	return error instanceof Error && STALE_HANDLE_ERROR.test(error.message);
}

/**
 * Appends through pi.appendEntry. After /new or a session switch pi's handle is stale, but a running child
 * still owes its final event to the session it started in: only that stale-handle failure falls back to the
 * captured session manager. Every other failure propagates: pi adds an entry to memory before it writes the file,
 * so a committed-looking entry is no proof that it reached the disk, and a ledger that silently lost an event
 * would turn into wrong resume decisions. An entry is therefore never written a second time.
 */
export function createLedgerWriter(pi: Pick<ExtensionAPI, "appendEntry">, sessionManager: object, now: () => number = Date.now): LedgerWriter {
	return {
		append(entry) {
			const data: SpawnLedgerEntry = { ...entry, ts: now() };
			try {
				pi.appendEntry(SPAWN_LEDGER_CUSTOM_TYPE, data);
			} catch (error) {
				if (!isStaleHandleError(error)) {
					throw error;
				}
				const direct: unknown = Reflect.get(sessionManager, "appendCustomEntry");
				if (typeof direct !== "function") {
					throw error;
				}
				Reflect.apply(direct, sessionManager, [SPAWN_LEDGER_CUSTOM_TYPE, data]);
			}
		},
	};
}
