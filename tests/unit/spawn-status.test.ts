import { expect, test, vi } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createState } from "../../state.js";
import { registerSpawnProgress } from "../../spawn/status.js";
import type { SpawnProgressSnapshot } from "../../spawn/progress.js";
import { createCommandContext, createSession, createToolContext, createUIContext } from "./helpers.js";
import { createTestHost, getCommand, getTool } from "./test-host.js";
import { isRecord } from "../assertions.js";

const progress: SpawnProgressSnapshot = {
	phase: "retry",
	elapsedMs: 12000,
	quietMs: 9000,
	warning: true,
	activeTools: [{ toolCallId: "t", toolName: "read" }],
	retry: { attempt: 2, maxAttempts: 3, remainingDelayMs: 4000 },
};

async function fixture(count = 0, long = false) {
	const state = createState();
	const snapshot = vi.fn(() => ({
		...progress,
		activeTools: long ? Array.from({ length: 25 }, (_, i) => ({ toolCallId: String(i), toolName: "😀\n".repeat(200) })) : progress.activeTools,
	}));
	const dispose = vi.fn();
	for (let i = 0; i < count; i++) {
		state.childProgress.set(`child-${i}`, { model: long ? "😀".repeat(400) : "model", snapshot, dispose, session: createSession([]) });
	}
	const pi = await createTestHost((api) => {
		registerSpawnProgress(api, state);
	});
	return { pi, snapshot, dispose, query: () => getTool(pi, "spawn_status").execute("status", {}, undefined, undefined, createToolContext()) };
}

test("status reports an empty active set", async () => {
	const f = await fixture();
	expect(await f.query()).toMatchObject({ content: [{ type: "text", text: "No active child agents." }], details: { children: [], omittedChildren: 0 } });
});

test("status lists children, elapsed/quiet time, tools and retry without private payloads or mutation", async () => {
	const f = await fixture(2);
	const result = await f.query();
	const text = JSON.stringify(result.content);
	for (const expected of ["child-0", "child-1", "model", "12s", "9s", "read", "retry 2/3", "4s", "no activity observed"]) {
		expect(text).toContain(expected);
	}
	expect(result.details).toMatchObject({
		children: [
			{ toolCallId: "child-0", progress, omittedTools: 0 },
			{ toolCallId: "child-1", progress, omittedTools: 0 },
		],
	});
	expect(text).not.toMatch(/prompt|arguments|errorMessage/);
	expect(f.dispose).not.toHaveBeenCalled();
	expect(f.snapshot).toHaveBeenCalledTimes(2);
});

function statusDetails(value: unknown): { children: unknown[]; omittedChildren: unknown } {
	if (!isRecord(value) || !Array.isArray(value.children)) {
		throw new Error("missing children");
	}
	return { children: value.children, omittedChildren: value.omittedChildren };
}

test("status caps children, tools, labels and UTF-8 text with explicit omissions", async () => {
	const f = await fixture(60, true);
	const result = await f.query();
	const details = statusDetails(result.details);
	expect({ count: details.children.length, omitted: details.omittedChildren }).toStrictEqual({ count: 50, omitted: 10 });
	for (const child of details.children) {
		if (!isRecord(child) || typeof child.model !== "string" || !isRecord(child.progress) || !Array.isArray(child.progress.activeTools)) {
			throw new Error("invalid child");
		}
		expect({ labelBounded: child.model.length <= 160, tools: child.progress.activeTools.length, omitted: child.omittedTools }).toStrictEqual({
			labelBounded: true,
			tools: 20,
			omitted: 5,
		});
		for (const tool of child.progress.activeTools as unknown[]) {
			expect(isRecord(tool) && typeof tool.toolName === "string" && tool.toolName.length <= 160).toBe(true);
		}
	}
	const text = result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("");
	expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(16384);
	expect(text).toMatch(/truncated[\s\S]*omitted/);
});

test("slash status notifies synchronously without waiting for idle", async () => {
	const f = await fixture(1);
	const notify = vi.fn();
	const waitForIdle = vi.fn(() => new Promise<void>(() => undefined));
	await getCommand(f.pi, "spawn-status").handler("", createCommandContext({ waitForIdle, ui: createUIContext({ notify }) }));
	expect(waitForIdle).not.toHaveBeenCalled();
	expect(notify).toHaveBeenCalledWith(expect.stringContaining("child-0"), "info");
});

async function statusNotice(pi: Awaited<ReturnType<typeof createTestHost>>): Promise<string> {
	const notify = vi.fn();
	await getCommand(pi, "spawn-status").handler("", createCommandContext({ ui: createUIContext({ notify }) }));
	return String(notify.mock.calls[0]?.[0]);
}

async function rowHost(entries: [string, SpawnProgressSnapshot, string?][]) {
	const state = createState();
	for (const [id, snapshot, model] of entries) {
		state.childProgress.set(id, { model: model ?? "m", snapshot: () => snapshot, dispose: vi.fn(), session: createSession([]) });
	}
	return createTestHost((api) => {
		registerSpawnProgress(api, state);
	});
}

const quietRunning: SpawnProgressSnapshot = {
	phase: "tool",
	elapsedMs: 12 * 60000,
	quietMs: 5 * 60000,
	warning: true,
	activeTools: [{ toolCallId: "t", toolName: "rg" }],
};

test("slash status renders one aligned row per running child in the inline words", async () => {
	const pi = await rowHost([
		["researcher", quietRunning],
		["writer", { ...quietRunning, warning: false, quietMs: 3000, elapsedMs: 72000, activeTools: [], phase: "model" }],
	]);
	const lines = (await statusNotice(pi)).split("\n");
	expect(lines).toStrictEqual(["researcher   ◐ quiet 5m · still running · last: rg · elapsed 12m", "writer       ● thinking · active 3s ago · elapsed 1m12s"]);
});

test("slash status aligns wide labels by visible width, not code units", async () => {
	const pi = await rowHost([
		["中文", quietRunning],
		["ab", { ...quietRunning, warning: false, quietMs: 3000, elapsedMs: 72000, activeTools: [], phase: "model" }],
	]);
	const lines = (await statusNotice(pi)).split("\n");
	// "中文" is 2 code units but 4 columns; the detail column must start at the same visible column on both rows.
	const column = (line: string) => visibleWidth(line.slice(0, line.includes("◐") ? line.indexOf("◐") : line.indexOf("●")));
	expect(new Set(lines.map(column)).size).toBe(1);
});

test("slash status shows ten rows then +N more", async () => {
	const entries: [string, SpawnProgressSnapshot][] = Array.from({ length: 12 }, (_, i) => [`c${i}`, quietRunning]);
	const lines = (await statusNotice(await rowHost(entries))).split("\n");
	expect({ rows: lines.length, last: lines.at(-1) }).toStrictEqual({ rows: 11, last: "+2 more" });
});

test("slash status says so when no child is running", async () => {
	expect(await statusNotice(await rowHost([]))).toBe("No active child agents.");
});

test("slash status escapes hostile labels exactly once", async () => {
	const pi = await rowHost([["a\\b\u001b[2J", { ...quietRunning, activeTools: [{ toolCallId: "t", toolName: "r\\d" }] }, "m\nx"]]);
	const text = await statusNotice(pi);
	expect(text).not.toContain("\u001b");
	expect(text).not.toContain("\n");
	expect(text).toBe("a\\\\b\\x1B[2J   ◐ quiet 5m · still running · last: r\\\\d · elapsed 12m");
});

test("slash status stays within 16 KiB with maximal hostile labels", async () => {
	const hostile = "\u001b\n".repeat(200);
	const entries: [string, SpawnProgressSnapshot, string][] = Array.from({ length: 10 }, (_, i) => [
		`${hostile}${i}`,
		{ ...quietRunning, activeTools: Array.from({ length: 20 }, () => ({ toolCallId: "t", toolName: hostile })) },
		hostile,
	]);
	const text = await statusNotice(await rowHost(entries));
	expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(16384);
});

test("spawn_status tool keeps its text and details shape", async () => {
	const f = await fixture(1);
	const result = await f.query();
	expect(result.content).toStrictEqual([expect.objectContaining({ type: "text", text: expect.stringContaining("child-0 (model): ") as unknown })]);
	expect(statusDetails(result.details)).toStrictEqual({ children: expect.any(Array) as unknown, omittedChildren: 0 });
});
