import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { createSpawnProgress, DEFAULT_SPAWN_STALE_MS, parseSpawnStaleMs } from "../../spawn/progress.js";

const assistant: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "private output" }],
	api: "openai-completions",
	provider: "test",
	model: "test",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	stopReason: "stop",
	timestamp: 0,
};
const delta: AgentSessionEvent = {
	type: "message_update",
	message: assistant,
	assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "private delta", partial: assistant },
};
const startTool = (id: string): AgentSessionEvent => ({
	type: "tool_execution_start",
	toolCallId: id,
	toolName: "read",
	args: { secret: "private arguments" },
});
const updateTool = (id: string): AgentSessionEvent => ({
	type: "tool_execution_update",
	toolCallId: id,
	toolName: "read",
	args: {},
	partialResult: "private result",
});
const endTool = (id: string): AgentSessionEvent => ({ type: "tool_execution_end", toolCallId: id, toolName: "read", result: "private result", isError: false });

describe("spawn stale configuration", () => {
	test.each([
		[undefined, 300000],
		["0", 0],
		["1000", 1000],
		["9007199254740991", Number.MAX_SAFE_INTEGER],
	] as const)("accepts %s", (value, expected) => {
		expect(parseSpawnStaleMs(value)).toBe(expected);
	});
	test("defaults to five minutes", () => {
		expect(DEFAULT_SPAWN_STALE_MS).toBe(300000);
	});
	test.each([true, false, "-1", "1.5", "NaN", "Infinity", "", " ", " 1000", "1e3", "+1", "9007199254740992"])("rejects %s", (value) => {
		expect(() => parseSpawnStaleMs(value)).toThrow("Invalid --spawn-stale-ms");
	});
});

describe("spawn progress", () => {
	test("warns at the quiet threshold, not before", () => {
		const tracker = createSpawnProgress(50);
		expect(tracker.snapshot(300049, 300000)).toEqual({ phase: "starting", elapsedMs: 299999, quietMs: 299999, activeTools: [], warning: false });
		expect(tracker.snapshot(300050, 300000).warning).toBe(true);
	});
	test("zero disables warnings, not tracking", () => {
		const tracker = createSpawnProgress(0);
		tracker.observe(startTool("a"), 100);
		expect(tracker.snapshot(1000000, 0)).toMatchObject({
			phase: "tool",
			quietMs: 999900,
			warning: false,
			activeTools: [{ toolCallId: "a", toolName: "read" }],
		});
	});
	test("durations are nonnegative", () => {
		const tracker = createSpawnProgress(100);
		expect(tracker.snapshot(0, 1)).toMatchObject({ elapsedMs: 0, quietMs: 0, warning: false });
	});
	test.each([delta, startTool("a"), updateTool("a"), endTool("a")])("$type resets observed silence", (event) => {
		const tracker = createSpawnProgress(0);
		tracker.observe(event, 300001);
		expect(tracker.snapshot(300002, 300000)).toMatchObject({ quietMs: 1, warning: false });
	});
	test("bookkeeping and user messages do not count as model activity", () => {
		const tracker = createSpawnProgress(0);
		tracker.observe({ type: "queue_update", steering: ["private prompt"], followUp: [] }, 299999);
		tracker.observe({ type: "entry_appended", entry: { type: "session_info", id: "a", parentId: null, timestamp: "", name: "private" } }, 299999);
		tracker.observe({ type: "message_start", message: { role: "user", content: "private", timestamp: 0 } }, 299999);
		expect(tracker.snapshot(300000, 300000)).toMatchObject({ phase: "starting", quietMs: 300000, warning: true });
	});
	test("overlapping tools survive model streaming and interleaved updates", () => {
		const tracker = createSpawnProgress(0);
		tracker.observe(startTool("a"), 1);
		tracker.observe(startTool("b"), 2);
		tracker.observe(delta, 3);
		tracker.observe(updateTool("a"), 4);
		expect(tracker.snapshot(5, 10).activeTools).toEqual([
			{ toolCallId: "a", toolName: "read" },
			{ toolCallId: "b", toolName: "read" },
		]);
		tracker.observe(endTool("a"), 6);
		expect(tracker.snapshot(7, 10)).toMatchObject({ phase: "tool", activeTools: [{ toolCallId: "b", toolName: "read" }] });
		tracker.observe(endTool("b"), 8);
		expect(tracker.snapshot(9, 10)).toMatchObject({ phase: "model", activeTools: [] });
	});
	test("snapshots retain no payloads and cannot mutate tracker state", () => {
		const tracker = createSpawnProgress(0);
		tracker.observe(startTool("a"), 1);
		tracker.observe(delta, 2);
		const before = tracker.snapshot(3, 10);
		before.activeTools.splice(0, 1, { toolCallId: "fake", toolName: "fake" });
		expect(tracker.snapshot(4, 10).activeTools).toEqual([{ toolCallId: "a", toolName: "read" }]);
		expect(JSON.stringify(tracker.snapshot(4, 10))).not.toContain("private");
	});
	test.each(["auto_retry_start", "summarization_retry_scheduled"] as const)(
		"%s grants advertised delay plus threshold without needing an end event",
		(type) => {
			const tracker = createSpawnProgress(0);
			tracker.observe({ type, attempt: 2, maxAttempts: 3, delayMs: 600000, errorMessage: "private error" }, 100);
			expect(tracker.snapshot(200, 300000)).toMatchObject({
				phase: "retry",
				quietMs: 200,
				retry: { attempt: 2, maxAttempts: 3, remainingDelayMs: 599900 },
				warning: false,
			});
			expect(tracker.snapshot(900099, 300000).warning).toBe(false);
			expect(tracker.snapshot(900100, 300000).warning).toBe(true);
			expect(JSON.stringify(tracker.snapshot(900100, 300000))).not.toContain("private");
		},
	);
	test("bookkeeping cannot clear retry grace; retry snapshots own their objects", () => {
		const tracker = createSpawnProgress(0);
		tracker.observe({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 600000, errorMessage: "private" }, 100);
		const snapshot = tracker.snapshot(200, 300000);
		Object.assign(snapshot.retry ?? {}, { attempt: 999 });
		tracker.observe({ type: "queue_update", steering: [], followUp: [] }, 500000);
		expect(tracker.snapshot(600100, 300000)).toMatchObject({ quietMs: 600100, warning: false, retry: { attempt: 1, remainingDelayMs: 0 } });
	});
	test("actual model activity clears retry backoff", () => {
		const tracker = createSpawnProgress(0);
		tracker.observe({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 600000, errorMessage: "private" }, 100);
		tracker.observe(delta, 200);
		expect(tracker.snapshot(201, 300000)).toEqual({ phase: "model", elapsedMs: 201, quietMs: 1, activeTools: [], warning: false });
		expect(tracker.snapshot(300200, 300000).warning).toBe(true);
	});
	test("compaction retry attempts and completion change phase", () => {
		const tracker = createSpawnProgress(0);
		tracker.observe({ type: "compaction_start", reason: "threshold" }, 1);
		expect(tracker.snapshot(2, 10).phase).toBe("compaction");
		tracker.observe({ type: "summarization_retry_scheduled", attempt: 1, maxAttempts: 3, delayMs: 100, errorMessage: "private" }, 3);
		tracker.observe({ type: "summarization_retry_attempt_start", source: "compaction", reason: "threshold" }, 103);
		expect(tracker.snapshot(104, 10)).toEqual({ phase: "compaction", elapsedMs: 104, quietMs: 1, activeTools: [], warning: false });
		tracker.observe({ type: "summarization_retry_finished" }, 105);
		tracker.observe({ type: "compaction_end", reason: "threshold", result: undefined, aborted: false, willRetry: false }, 106);
		expect(tracker.snapshot(107, 10).phase).toBe("settling");
	});
	test("agent end is not final and preserves outstanding tools for later retries", () => {
		const tracker = createSpawnProgress(0);
		tracker.observe(startTool("a"), 1);
		tracker.observe({ type: "agent_end", messages: [], willRetry: true }, 2);
		expect(tracker.snapshot(3, 10)).toMatchObject({ phase: "settling", activeTools: [{ toolCallId: "a", toolName: "read" }] });
		tracker.observe({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 100, errorMessage: "private" }, 4);
		expect(tracker.snapshot(5, 10).phase).toBe("retry");
		tracker.observe({ type: "auto_retry_end", success: true, attempt: 1 }, 104);
		expect(tracker.snapshot(105, 10)).toMatchObject({ phase: "settling", quietMs: 1 });
	});
});
