import { createExtensionRuntime } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { progressLabel, formatSpawnProgress } from "../../spawn/progress-display.js";
import { createState } from "../../state.js";
import { registerSpawnProgress } from "../../spawn/status.js";
import type { SpawnProgressSnapshot } from "../../spawn/progress.js";
import { createSession, createToolContext, createUIContext } from "./helpers.js";
import { createTestHost, getTool } from "./test-host.js";
import { isRecord } from "../assertions.js";

function statusText(result: unknown): string {
	if (!isRecord(result) || !Array.isArray(result.content) || !isRecord(result.content[0]) || typeof result.content[0].text !== "string") {
		throw new Error("unexpected status result");
	}
	return result.content[0].text;
}

test("progressLabel escapes once", () => {
	expect(progressLabel("a\\b")).toBe("a\\\\b");
});
test("progressLabel neutralizes escape codes and newlines", () => {
	const out = progressLabel("x\u001b[2Jy\nz");
	expect(out).not.toContain("\u001b");
	expect(out).not.toContain("\n");
});

const progress: SpawnProgressSnapshot = {
	phase: "tool",
	elapsedMs: 1000,
	quietMs: 0,
	warning: false,
	activeTools: [{ toolCallId: "t\\1", toolName: "re\\ad" }],
};

test("status display escapes a single backslash exactly once", async () => {
	const state = createState();
	state.childProgress.set("c\\0", {
		model: "m\\x",
		snapshot: () => progress,
		dispose: vi.fn(),
		session: createSession([]),
	});
	const pi = await createTestHost((api) => {
		registerSpawnProgress(api, state);
	});
	const result = await getTool(pi, "spawn_status").execute("status", {}, undefined, undefined, createToolContext());
	const text = statusText(result);
	expect(text).toContain("c\\\\0 (m\\\\x)");
	expect(text).toContain("tools: re\\\\ad");
	expect(text).not.toContain("\\\\\\\\");
	const details = isRecord(result) && isRecord(result.details) ? result.details : undefined;
	expect(details?.children).toEqual([expect.objectContaining({ toolCallId: "c\\0", model: "m\\x" })]);
});

test("status text and details neutralize hostile model ids", async () => {
	const state = createState();
	state.childProgress.set("c", {
		model: "evil\u001b[2J\nmodel",
		snapshot: () => progress,
		dispose: vi.fn(),
		session: createSession([]),
	});
	const pi = await createTestHost((api) => {
		registerSpawnProgress(api, state);
	});
	const result = await getTool(pi, "spawn_status").execute("status", {}, undefined, undefined, createToolContext());
	const text = statusText(result);
	expect(text).not.toContain("\u001b");
	expect(text.split("\n")).toHaveLength(1);
	expect(text).toContain("evil\\x1B[2J\\nmodel");
});

test("formatSpawnProgress does not re-escape already-raw tool names", () => {
	expect(formatSpawnProgress(progress)).toContain("tools: re\\\\ad");
});

test("index-level: hostile model id never reaches live progress payloads raw", async () => {
	const { executeSpawn } = await import("../../spawn/index.js");
	const session = Object.assign(createSession([{ role: "assistant", content: [{ type: "text", text: "answer" }] }]), {
		subscribe: () => () => undefined,
		abort: vi.fn(() => Promise.resolve()),
		dispose: vi.fn(),
		prompt: () => new Promise<void>(() => undefined),
	});
	const factory = vi.fn(() => Promise.resolve({ session, extensionsResult: { extensions: [], errors: [], runtime: createExtensionRuntime() } }));
	const notify = vi.fn<(message: unknown, level?: unknown) => void>();
	const setStatus = vi.fn<(key: unknown, text: unknown) => void>();
	const updates = vi.fn<(value: unknown) => void>();
	const ctx = createToolContext({ hasUI: true, ui: createUIContext({ notify, setStatus }) });
	ctx.model = {
		id: "bad\u001b[2J\nid",
		provider: "test",
		api: "openai-completions",
		name: "m",
		baseUrl: "http://localhost.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 10000,
		maxTokens: 1000,
	};
	const state = createState();
	const pi = await createTestHost((api) => {
		registerSpawnProgress(api, state);
	});
	void executeSpawn("child", pi, ctx, state, { prompt: "p" }, new AbortController().signal, updates, "off", factory);
	await Promise.resolve();
	const texts = [...notify.mock.calls.map((c) => c[0]), ...setStatus.mock.calls.map((c) => c[1]), ...updates.mock.calls.map((c) => statusText(c[0]))];
	expect(texts.length).toBeGreaterThan(0);
	for (const text of texts) {
		expect(text).not.toContain("\u001b");
		expect(text).not.toContain("\n");
	}
});
