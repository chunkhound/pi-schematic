import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { classifyChildError, renderDispositionText, summarizeReason } from "../../spawn/disposition.js";
import { foldLedger } from "../../spawn/ledger.js";
import { acquireChildLock, isChildLocked } from "../../spawn/lock.js";
import { decideResume } from "../../spawn/resume.js";
import { checkChildFile, createChildSession, isChildId } from "../../spawn/store.js";

const TAG = /\[spawn disposition=(\w+) child=([\w.-]+)\]/g;

test.for([
	['503: {"message":"overloaded"}', "resumeEligible"],
	['500: {"message":"server"}', "resumeEligible"],
	['429: {"code":"rate_limit_exceeded"}', "resumeEligible"],
	['429: {"code":"insufficient_quota"}', "remediationRequired"],
	['401: {"code":"invalid_api_key"}', "remediationRequired"],
	["403: forbidden", "remediationRequired"],
	["402: billing hard limit", "remediationRequired"],
	["418: weird", "remediationRequired"],
	["Connection error.", "resumeEligible"],
	["terminated", "resumeEligible"],
	["Stream ended without finish_reason", "resumeEligible"],
	["Error reading response: malformed server-sent event JSON.", "remediationRequired"],
	["something nobody has seen", "remediationRequired"],
	[undefined, "remediationRequired"],
] as const)("classifyChildError(%s) is %s", ([message, expected]) => {
	expect(classifyChildError(message)).toBe(expected);
});

test("every rendered disposition has exactly one tag and only the matching guidance", () => {
	const eligible = renderDispositionText("resumeEligible", "a1b2c3d4", "Connection error.");
	expect(eligible).toBe(
		'Child agent interrupted: Connection error.\n[spawn disposition=resumeEligible child=a1b2c3d4]\nWork is saved. To continue, call spawn with { "resume": "a1b2c3d4" }.',
	);
	const blocked = renderDispositionText("remediationRequired", "e5f6a7b8", "429 insufficient_quota");
	expect(blocked).toBe(
		"Child agent blocked: 429 insufficient_quota.\n[spawn disposition=remediationRequired child=e5f6a7b8]\nThe user must resolve billing, then run /spawn-ack e5f6a7b8. Do not retry.",
	);
	const terminal = renderDispositionText("terminal", "c9d0e1f2", "produced no output");
	expect(terminal).toBe(
		"Child agent ended: produced no output.\n[spawn disposition=terminal child=c9d0e1f2]\nThis child cannot be resumed. Spawn a fresh child if the work is still needed.",
	);
	for (const text of [eligible, blocked, terminal]) {
		expect([...text.matchAll(TAG)]).toHaveLength(1);
	}
});

test("a reason is flattened to one bounded line", () => {
	expect(summarizeReason("a\n\n b")).toBe("a b");
	expect(summarizeReason("")).toBe("no error message");
	expect(summarizeReason("x".repeat(1000)).length).toBeLessThan(400);
});

test("the per-child lock refuses the same id and lets different ids run together", () => {
	const releaseA = acquireChildLock("lock-a");
	const releaseB = acquireChildLock("lock-b");
	expect(releaseA).toBeDefined();
	expect(releaseB).toBeDefined();
	expect(acquireChildLock("lock-a")).toBeUndefined();
	expect(isChildLocked("lock-a")).toBe(true);
	releaseA?.();
	expect(isChildLocked("lock-a")).toBe(false);
	releaseB?.();
});

function ledgerEntry(childId: string, event: string, disposition?: string) {
	return {
		type: "custom",
		customType: "pi-schematic-spawn",
		data: { childId, file: `/s/spawn/t_${childId}.jsonl`, toolCallId: "t", ts: 1, event, disposition },
	};
}

test("the ledger fold keeps the latest event and drops an acknowledgement on renewed failure", () => {
	const records = foldLedger([
		{ type: "message" },
		ledgerEntry("c1", "started"),
		ledgerEntry("c1", "failed", "remediationRequired"),
		ledgerEntry("c1", "acknowledged"),
		ledgerEntry("c2", "started"),
		{ type: "custom", customType: "other", data: {} },
	]);
	expect(records.get("c1")?.latest.event).toBe("failed");
	expect(records.get("c1")?.acknowledged).toBe(true);
	expect(records.get("c2")?.latest.event).toBe("started");
});

test("a renewed failure invalidates an earlier acknowledgement and a stray acknowledgement creates no record", () => {
	const renewed = foldLedger([
		ledgerEntry("c1", "started"),
		ledgerEntry("c1", "failed", "remediationRequired"),
		ledgerEntry("c1", "acknowledged"),
		ledgerEntry("c1", "resumed"),
		ledgerEntry("c1", "failed", "remediationRequired"),
	]);
	expect(renewed.get("c1")?.acknowledged).toBe(false);
	expect(foldLedger([ledgerEntry("c9", "acknowledged")]).size).toBe(0);
});

test.for([
	["../../outside", false],
	["a/b", false],
	["bad id", false],
	["x;rm", false],
	["01a225d0-6627-726d-ba32-7fc2c4d25187", true],
	["a.b_c-d", true],
] as const)("isChildId(%s) is %s", ([id, expected]) => {
	expect(isChildId(id)).toBe(expected);
});

function recordOf(event: string, disposition?: string, acknowledged = false) {
	const entries = [ledgerEntry("c1", "started"), ledgerEntry("c1", event, disposition), ...(acknowledged ? [ledgerEntry("c1", "acknowledged")] : [])];
	return foldLedger(entries).get("c1");
}

function refusalText(decision: ReturnType<typeof decideResume>): string {
	if (decision.kind !== "refuse") {
		throw new Error(`expected a refusal, got ${decision.kind}`);
	}
	return decision.text;
}

test("invalid, unknown, succeeded, terminal and locked children are refused with their id and no tag", () => {
	const refusals = [
		[refusalText(decideResume("../x", undefined, false)), "../x"],
		[refusalText(decideResume("nope", undefined, false)), "nope"],
		[refusalText(decideResume("c1", recordOf("succeeded"), false)), "already completed"],
		[refusalText(decideResume("c1", recordOf("failed", "terminal"), false)), "c1"],
		[refusalText(decideResume("c1", recordOf("failed", "resumeEligible"), true)), "in progress"],
	] as const;
	for (const [text, expected] of refusals) {
		expect(text).toContain(expected);
	}
	expect(refusals.flatMap(([text]) => [...text.matchAll(TAG)])).toHaveLength(0);
});

test("eligible children resume and remediation children need an acknowledgement after the latest failure", () => {
	expect(decideResume("c1", recordOf("failed", "resumeEligible"), false).kind).toBe("resume");
	expect(decideResume("c1", recordOf("failed", "remediationRequired"), false).kind).toBe("needsAck");
	expect(decideResume("c1", recordOf("failed", "remediationRequired", true), false).kind).toBe("resume");
});

test("the store names child files inside the parent's spawn dir and never treats a missing file as present", () => {
	const dir = mkdtempSync(join(tmpdir(), "spawn-store-"));
	try {
		const manager = createChildSession(dir, dir);
		const file = manager.getSessionFile();
		const named = file ?? "";
		expect(named).toContain(join(dir, "spawn"));
		expect(named).toMatch(new RegExp(`_${manager.getSessionId()}\\.jsonl$`));
		expect(checkChildFile(dir, named, manager.getSessionId())).toStrictEqual({ ok: false, reason: "missing" });
		expect(checkChildFile(dir, join(dir, "elsewhere.jsonl"), "x")).toStrictEqual({ ok: false, reason: "outside" });
		expect(existsSync(named)).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
