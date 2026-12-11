import { createExtensionRuntime } from "@earendil-works/pi-coding-agent";
import { visibleWidth as visibleWidthForLine } from "@earendil-works/pi-tui";
import { expect, test, vi } from "vitest";
import { boundRaw, progressLabel, formatSpawnProgress } from "../../spawn/progress-display.js";
import { createState } from "../../state.js";
import { registerSpawnProgress } from "../../spawn/status.js";
import type { SpawnProgressSnapshot } from "../../spawn/progress.js";
import { createSession, createToolContext, createUIContext } from "./helpers.js";
import { createTestHost, getTool } from "./test-host.js";
import { isRecord } from "../assertions.js";
import { formatProgressLine, type ProgressLineInput } from "../../spawn/progress-line.js";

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
	await vi.waitFor(() => {
		expect([...notify.mock.calls, ...setStatus.mock.calls, ...updates.mock.calls].length).toBeGreaterThan(0);
	});
	const texts = [...notify.mock.calls.map((c) => c[0]), ...setStatus.mock.calls.map((c) => c[1]), ...updates.mock.calls.map((c) => statusText(c[0]))];
	expect(texts.length).toBeGreaterThan(0);
	for (const text of texts) {
		expect(text).not.toContain("\u001b");
		expect(text).not.toContain("\n");
	}
});

const lineBase: ProgressLineInput = { phase: "tool", quietMs: 3000, elapsedMs: 72000, staleMs: 300000, tools: ["rg"], fresh: true };

test("line: active", () => {
	expect(formatProgressLine({ ...lineBase }, 120)).toEqual({ text: "● rg · active 3s ago · 1m12s", tone: "dim" });
});
test("line: quiet past threshold is neutral and warning-toned", () => {
	const r = formatProgressLine({ ...lineBase, quietMs: 300000, elapsedMs: 600000 }, 120);
	expect(r.tone).toBe("warning");
	expect(r.text).toBe("◐ quiet 5m · still running · last: rg");
	expect(r.text).not.toMatch(/stuck|hung|fail/i);
});
test("line: retry delay is not quiet", () => {
	const r = formatProgressLine(
		{ ...lineBase, phase: "retry", quietMs: 400000, tools: [], retry: { attempt: 2, maxAttempts: 3, remainingDelayMs: 12000 } },
		120,
	);
	expect(r.tone).toBe("dim");
	expect(r.text).toBe("↻ retry 2/3 in 12s · 1m12s");
});
test("line: parallel tools collapse", () => {
	expect(formatProgressLine({ ...lineBase, tools: ["rg", "read", "bash"] }, 120).text).toContain("rg +2");
});
test("line: stale clock shows no age", () => {
	expect(formatProgressLine({ ...lineBase, fresh: false }, 120).text).toContain("as of last update");
});
test("line: never exceeds width, drops elapsed then step", () => {
	for (const w of [120, 60, 40, 20, 8, 1]) {
		expect(visibleWidthForLine(formatProgressLine({ ...lineBase }, w).text)).toBeLessThanOrEqual(w);
	}
	expect(formatProgressLine({ ...lineBase }, 24).text.startsWith("● ")).toBe(true);
});
test("line: staleMs 0 never yields warning tone", () => {
	const r = formatProgressLine({ ...lineBase, quietMs: 10000000, staleMs: 0 }, 120);
	expect(r.tone).toBe("dim");
	expect(r.text).not.toContain("quiet");
});
test("line: starting phase", () => {
	expect(formatProgressLine({ ...lineBase, phase: "starting", tools: [], quietMs: 0, elapsedMs: 2000 }, 120).text).toBe("○ starting · 2s");
});
test("line: model phase without tools", () => {
	expect(formatProgressLine({ ...lineBase, phase: "model", tools: [], quietMs: 8000, elapsedMs: 72000 }, 120).text).toBe("● thinking · active 8s ago · 1m12s");
});
test("line: whole-minute elapsed", () => {
	expect(formatProgressLine({ ...lineBase, elapsedMs: 300000 }, 120).text).toBe("● rg · active 3s ago · 5m");
});
test("line: width 1 and 8 never exceed width and keep text", () => {
	for (const w of [1, 8]) {
		const r = formatProgressLine({ ...lineBase }, w);
		expect(visibleWidthForLine(r.text)).toBeLessThanOrEqual(w);
		expect(r.text.length).toBeGreaterThan(0);
	}
});
test("line: narrow width keeps marker and quiet label, drops elapsed then step", () => {
	const quiet: ProgressLineInput = { ...lineBase, quietMs: 300000, elapsedMs: 600000 };
	expect(formatProgressLine(quiet, 40).text).toBe("◐ quiet 5m · still running · last: rg");
	expect(formatProgressLine(quiet, 30).text).toBe("◐ quiet 5m · still running");
	expect(formatProgressLine(quiet, 20).text.startsWith("◐ quiet 5m")).toBe(true);
	const active = formatProgressLine({ ...lineBase }, 24).text;
	expect(active).toBe("● rg · active 3s ago");
});

test("boundRaw never splits a surrogate pair when truncating", () => {
	// 147 ASCII units then an astral emoji (2 UTF-16 units) straddles the 148-unit cut.
	const value = `${"a".repeat(147)}😀${"b".repeat(30)}`;
	const out = boundRaw(value);
	expect(out).toMatch(/\[truncated\]$/);
	const hasLoneHighSurrogate = Array.from({ length: out.length }, (_, i) => {
		const code = out.charCodeAt(i);
		return code >= 0xd800 && code <= 0xdbff && !(out.charCodeAt(i + 1) >= 0xdc00 && out.charCodeAt(i + 1) <= 0xdfff);
	}).some(Boolean);
	expect(hasLoneHighSurrogate).toBe(false);
});
