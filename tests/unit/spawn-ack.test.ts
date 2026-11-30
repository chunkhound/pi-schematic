import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { acknowledgeById, confirmResume, needsAcknowledgement, recordAcknowledgement } from "../../spawn/ack.js";
import { foldLedger, type BranchSource, type ChildRecord } from "../../spawn/ledger.js";
import { reportUnfinishedChildren } from "../../spawn/report.js";
import { acquireChildLock } from "../../spawn/lock.js";

const TYPE = "pi-schematic-spawn";

interface TestEntry {
	type: string;
	customType: string;
	data: Record<string, unknown>;
}

function entry(childId: string, event: string, disposition?: string): TestEntry {
	return {
		type: "custom",
		customType: TYPE,
		data: { childId, file: `/s/spawn/1_${childId}.jsonl`, toolCallId: "t", ts: 1, event, ...(disposition === undefined ? {} : { disposition }) },
	};
}

function recordOf(branch: readonly TestEntry[], id: string): ChildRecord {
	const found = foldLedger(branch).get(id);
	if (found === undefined) {
		throw new Error(`no record ${id}`);
	}
	return found;
}

function confirmCtx(confirm: () => Promise<boolean>, hasUI = true) {
	return { hasUI, ui: { confirm } };
}

/** A session manager double backed by a growing branch; appendEntry writes into it. */
function harness(initial: TestEntry[]) {
	const branch = [...initial];
	const pi = {
		appendEntry: vi.fn((customType: string, data?: unknown) => {
			branch.push({ type: "custom", customType, data: typeof data === "object" && data !== null ? { ...data } : {} });
		}),
	};
	const source: BranchSource = { getBranch: () => branch };
	const ctx = { sessionManager: source };
	const events = (id: string) =>
		foldLedger(branch)
			.get(id)
			?.events.map((e) => e.event);
	return { pi, ctx, events, branch };
}

const blocked = [entry("aa11", "started"), entry("aa11", "failed", "remediationRequired")];

test("acknowledgeById writes `acknowledged` once for a blocked child", () => {
	const h = harness(blocked);
	expect(acknowledgeById(h.pi, h.ctx, "aa11")).toMatchObject({ ok: true });
	expect(h.events("aa11")).toEqual(["started", "failed", "acknowledged"]);
	// A second ack is a no-op, not a second event.
	expect(acknowledgeById(h.pi, h.ctx, "aa11").text).toContain("already acknowledged");
	expect(h.pi.appendEntry).toHaveBeenCalledTimes(1);
});

test.for([
	["", "Usage"],
	["../x", "not a valid child id"],
	["bb22", "No spawn child bb22"],
	["cc33", "does not need acknowledgement"],
	["dd44", "does not need acknowledgement"],
] as const)("acknowledgeById(%j) is refused: %s", ([id, text]) => {
	const h = harness([...blocked, entry("cc33", "started"), entry("cc33", "failed", "resumeEligible"), entry("dd44", "started"), entry("dd44", "succeeded")]);
	const result = acknowledgeById(h.pi, h.ctx, id);
	expect(result.ok).toBe(false);
	expect(result.text).toContain(text);
	expect(h.pi.appendEntry).not.toHaveBeenCalled();
});

test("a renewed failure needs a new acknowledgement", () => {
	const h = harness([...blocked, entry("aa11", "acknowledged"), entry("aa11", "resumed"), entry("aa11", "failed", "remediationRequired")]);
	expect(needsAcknowledgement(recordOf([...blocked, entry("aa11", "acknowledged")], "aa11"))).toBe(false);
	expect(needsAcknowledgement(recordOf(h.branch, "aa11"))).toBe(true);
	expect(acknowledgeById(h.pi, h.ctx, "aa11").ok).toBe(true);
	expect(h.events("aa11")?.at(-1)).toBe("acknowledged");
});

test("recordAcknowledgement appends exactly one acknowledged event for the child", () => {
	const h = harness(blocked);
	recordAcknowledgement(h.pi, h.ctx, recordOf(blocked, "aa11"));
	expect(h.pi.appendEntry).toHaveBeenCalledWith(TYPE, expect.objectContaining({ childId: "aa11", event: "acknowledged" }));
});

const record = recordOf(blocked, "aa11");

test("confirmResume asks only with a UI and treats failure as no", async () => {
	const confirm = vi.fn(() => Promise.resolve(true));
	expect(await confirmResume(confirmCtx(confirm, false), record)).toBe(false);
	expect(confirm).not.toHaveBeenCalled();
	expect(await confirmResume(confirmCtx(confirm), record)).toBe(true);
	expect(confirm).toHaveBeenCalledTimes(1);
	expect(
		await confirmResume(
			confirmCtx(() => Promise.reject(new Error("stale"))),
			record,
		),
	).toBe(false);
});

test("reportUnfinishedChildren lists crashed, eligible and blocked children, skips finished and running ones, and writes nothing", () => {
	const dir = mkdtempSync(join(tmpdir(), "report-"));
	// The report only advertises children whose session file still exists.
	const onDisk = (e: TestEntry): TestEntry => {
		const file = join(dir, `${String(e.data.childId)}.jsonl`);
		writeFileSync(file, "");
		return { ...e, data: { ...e.data, file } };
	};
	const h = harness(
		[
			entry("c1", "started"),
			entry("c2", "started"),
			entry("c2", "failed", "resumeEligible"),
			...blocked,
			entry("c3", "started"),
			entry("c3", "succeeded"),
			entry("c4", "started"),
			entry("c4", "failed", "terminal"),
			entry("c5", "resumed"),
		].map(onDisk),
	);
	const release = acquireChildLock("c5");
	try {
		const text = reportUnfinishedChildren(h.ctx) ?? "";
		expect(text.split("\n")).toEqual([
			"3 unfinished spawn children in this session:",
			'- c1: resumeEligible (interrupted while running). Ask the model to resume it with spawn { "resume": "c1" }.',
			'- c2: resumeEligible. Ask the model to resume it with spawn { "resume": "c2" }.',
			"- aa11: remediationRequired. Resolve the cause, then run /spawn-ack aa11.",
		]);
		expect(h.pi.appendEntry).not.toHaveBeenCalled();
		// A child whose file is gone is not advertised: resume would only refuse it.
		rmSync(join(dir, "c1.jsonl"));
		expect(reportUnfinishedChildren(h.ctx)).not.toContain("c1");
	} finally {
		release?.();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("reportUnfinishedChildren is silent for an empty or finished ledger", () => {
	expect(reportUnfinishedChildren(harness([]).ctx)).toBeUndefined();
	expect(reportUnfinishedChildren(harness([entry("c3", "started"), entry("c3", "succeeded")]).ctx)).toBeUndefined();
});
