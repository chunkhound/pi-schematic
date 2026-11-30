import { expect, test, vi } from "vitest";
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
