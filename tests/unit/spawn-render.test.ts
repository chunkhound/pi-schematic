/**
 * Render-focused tests for the spawn module.
 *
 * Extracted from spawn.test.ts to keep focused suites. These tests
 * verify visual rendering of spawn results — collapsed/expanded
 * output, theme application, truncation display, and render caching.
 *
 * Execution and lifecycle tests remain in spawn.test.ts.
 */

import { afterEach, beforeAll, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { resetCapabilitiesCache, setCapabilities, visibleWidth } from "@earendil-works/pi-tui";
import { assertPresent, expectPrefix } from "../assertions.js";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { createState, type SchematicState } from "../../state.js";
import { getSingletons } from "../../runtime-singletons.js";
import { registerSpawnTool } from "../../spawn/index.js";
import { NestedAgentSessionComponent, spawnProgressTicker } from "../../spawn/renderer.js";
import {
	theme,
	ansiTheme,
	createSession,
	createToolRenderContext,
	stripAnsi,
	getRenderedLine,
	getLineContaining,
	assertShellBackgroundPreserved,
	createTheme,
} from "./helpers.js";
import { createTestHost, getToolRenderResult, type ToolRenderResult } from "./test-host.js";
import { createTestHarness, type TestHarness } from "../test-utils.js";

let h: TestHarness;

type SpawnRenderedResult = Parameters<ToolRenderResult>[0];

// Nested components hold shared-ticker subscriptions; every component a test renders is disposed afterwards so later tests start with an empty ticker.
const liveComponents = new Set<NestedAgentSessionComponent>();

async function makeChildSpawnTool(state: SchematicState) {
	const pi = await createTestHost((api) => {
		registerSpawnTool(api, state);
	});
	const renderResult = getToolRenderResult(pi, "spawn");
	return {
		renderResult: (...args: Parameters<typeof renderResult>) => {
			const component = renderResult(...args);
			if (component instanceof NestedAgentSessionComponent) {
				liveComponents.add(component);
			}
			return component;
		},
	};
}

// pi's theme is global and initTheme() cannot be undone, so every test in this file runs with it:
// nested tool components and the child's error message render only with a theme.
beforeAll(() => {
	initTheme();
});

beforeEach(() => {
	h = createTestHarness();
	return () => {
		h.teardown();
	};
});

afterEach(() => {
	for (const component of liveComponents) {
		component.dispose();
	}
	liveComponents.clear();
	if (spawnProgressTicker.size() !== 0) {
		throw new Error("shared progress ticker still has subscribers after the test");
	}
});

test("collapsed nested spawn render shows preview and stats", async () => {
	const state = createState();
	const childSpawnTool = await makeChildSpawnTool(state);
	const session = createSession([{ role: "assistant", content: [{ type: "text", text: "one\ntwo\nthree\nfour\nfive\nsix\nseven" }] }]);
	state.childSessions.set("tool-call-1", session);

	const component = childSpawnTool.renderResult(
		{
			content: [{ type: "text", text: "ignored" }],
			details: {
				model: "mock-model",
				thinking: "medium",
				truncated: true,
				stats: { inputTokens: 12, outputTokens: 34, turns: 2, cost: 0.125 },
			},
		},
		{ expanded: false, isPartial: false },
		theme,
		createToolRenderContext(),
	);

	const lines = component.render(120);
	expect(lines).toContainEqual(expect.stringContaining("mock-model • medium"));
	expect(lines).toContainEqual(expect.stringContaining("one"));
	expect(lines).toContainEqual(expect.stringContaining("five"));
	expect(lines).toContainEqual(expect.stringContaining("... 2 more lines"));
	expect(lines).toContainEqual(expect.stringContaining("tok 12/34"));
	expect(lines).toContainEqual(expect.stringContaining("trunc"));
});

test("spawn result identity formats default routed and unknown fallback", async () => {
	const state = createState();
	const childSpawnTool = await makeChildSpawnTool(state);
	const routed = childSpawnTool.renderResult(
		{
			content: [{ type: "text", text: "done" }],
			details: {
				model: "gpt-routed",
				thinking: "high",
				truncated: false,
				outcome: "success",
				route: { status: "routed", group: "review", provider: "openai", modelId: "gpt-routed" },
			},
		},
		{ expanded: false, isPartial: false },
		theme,
		createToolRenderContext(),
	);
	expect(routed.render(120)).toContainEqual(expect.stringContaining("review → openai/gpt-routed • high"));

	const inherited = childSpawnTool.renderResult(
		{
			content: [{ type: "text", text: "done" }],
			details: { model: "parent", thinking: "low", truncated: false, outcome: "success", route: { status: "inherited" } },
		},
		{ expanded: false, isPartial: false },
		theme,
		createToolRenderContext(),
	);
	expect(inherited.render(120)).toContainEqual(expect.stringContaining("✅ parent • low"));

	const fallback = childSpawnTool.renderResult(
		{
			content: [{ type: "text", text: "done" }],
			details: {
				model: "parent",
				thinking: "medium",
				truncated: false,
				outcome: "success",
				route: { status: "unknown-fallback", requestedGroup: "rev", provider: "openai", modelId: "parent" },
			},
		},
		{ expanded: false, isPartial: false },
		theme,
		createToolRenderContext(),
	);
	expect(fallback.render(120)).toContainEqual(expect.stringContaining("rev? fallback → openai/parent • medium"));

	const escaped = childSpawnTool.renderResult(
		{
			content: [{ type: "text", text: "done" }],
			details: {
				model: "unused",
				thinking: "low",
				truncated: false,
				outcome: "success",
				route: {
					status: "routed",
					group: "review\n\u001b",
					provider: "open\tai",
					modelId: "gpt\rrouted",
				},
			},
		},
		{ expanded: false, isPartial: false },
		theme,
		createToolRenderContext(),
	);
	const escapedLines = escaped.render(120);
	expect(escapedLines).toContainEqual(expect.stringContaining("review\\n\\x1B → open\\tai/gpt\\rrouted • low"));
	expect(escapedLines.filter((line: string) => line.includes("\u001b"))).toStrictEqual([]);
});

test("collapsed nested spawn render keeps all text blocks from the last assistant message", async () => {
	const state = createState();
	const childSpawnTool = await makeChildSpawnTool(state);
	const session = createSession([
		{
			role: "assistant",
			content: [
				{ type: "text", text: "first" },
				{ type: "text", text: "second" },
			],
		},
	]);
	state.childSessions.set("tool-call-1", session);

	const component = childSpawnTool.renderResult(
		{
			content: [{ type: "text", text: "ignored" }],
			details: { model: "mock-model", thinking: "medium", truncated: false },
		},
		{ expanded: false, isPartial: false },
		theme,
		createToolRenderContext(),
	);

	const lines = component.render(120);
	expect(lines).toContainEqual(expect.stringContaining("first"));
	expect(lines).toContainEqual(expect.stringContaining("second"));
});

async function renderCollapsedPreview(text: string, width: number): Promise<readonly string[]> {
	const state = createState();
	const childSpawnTool = await makeChildSpawnTool(state);
	state.childSessions.set("tool-call-1", createSession([{ role: "assistant", content: [{ type: "text", text }] }]));
	const component = childSpawnTool.renderResult(
		{
			content: [{ type: "text", text: "ignored" }],
			details: { model: "mock-model", thinking: "medium", truncated: false },
		},
		{ expanded: false, isPartial: false },
		theme,
		createToolRenderContext(),
	);
	return component.render(width);
}

test("collapsed nested spawn preview strips OSC 8 hyperlink sequences from child text", async () => {
	const lines = await renderCollapsedPreview("see \u001b]8;;https://example.com\u0007the docs\u001b]8;;\u0007 now", 120);

	const preview = lines.find((l: string) => l.includes("the docs"));
	assertPresent(preview, "preview line with the link label is rendered");
	expect(preview).toContain("see the docs now");
	expect(preview, `escape byte leaked: ${JSON.stringify(preview)}`).not.toContain("\u001b");
	expect(preview).not.toContain("example.com");
});

test("collapsed nested spawn preview strips erase and cursor-home sequences from child text", async () => {
	const lines = await renderCollapsedPreview("before\u001b[2Kmiddle\u001b[Hafter", 120);

	const preview = lines.find((l: string) => l.includes("before"));
	assertPresent(preview, "preview line is rendered");
	expect(preview).toContain("beforemiddleafter");
	expect(preview, `escape byte leaked: ${JSON.stringify(preview)}`).not.toContain("\u001b");
});

test("collapsed nested spawn preview leaves plain text unchanged", async () => {
	const lines = await renderCollapsedPreview("plain text, with unicode: café — 日本", 120);

	expect(lines).toContainEqual(expect.stringContaining("plain text, with unicode: café — 日本"));
});

test("collapsed nested spawn truncation preserves shell background across preview and stats lines", async () => {
	const state = createState();
	const childSpawnTool = await makeChildSpawnTool(state);
	const session = createSession([
		{ role: "assistant", content: [{ type: "text", text: "Research the nudge on toggle off TODO from the readonly mode plan." }] },
	]);
	state.childSessions.set("tool-call-1", session);

	const component = childSpawnTool.renderResult(
		{
			content: [{ type: "text", text: "ignored" }],
			details: {
				model: "mock-model",
				thinking: "medium",
				truncated: true,
				stats: { inputTokens: 12, outputTokens: 34, turns: 2, cost: 0.125 },
			},
		},
		{ expanded: false, isPartial: false },
		ansiTheme,
		createToolRenderContext(),
	);

	const lines = component.render(24);
	const previewLine = getRenderedLine(lines, (plain) => plain.includes("Research"));
	const statsLine = getRenderedLine(lines, (plain) => plain.includes("tok 12/34"));
	assertShellBackgroundPreserved(previewLine);
	assertShellBackgroundPreserved(statsLine);
	expect(stripAnsi(statsLine)).toMatch(/tok 12\/34/);
});

test("collapsed nested spawn keeps truncated stats line calm", async () => {
	const markerTheme = createTheme({
		fg: (name: string, text: string) => `<${name}>${text}</${name}>`,
		bg: (_name: string, text: string) => text,
		bold: (text: string) => text,
	});
	const state = createState();
	const childSpawnTool = await makeChildSpawnTool(state);
	const session = createSession([{ role: "assistant", content: [{ type: "text", text: "short preview" }] }]);
	state.childSessions.set("tool-call-1", session);

	const component = childSpawnTool.renderResult(
		{
			content: [{ type: "text", text: "ignored" }],
			details: {
				model: "mock-model",
				thinking: "medium",
				truncated: true,
				stats: { inputTokens: 12, outputTokens: 34, turns: 2, cost: 0.125 },
			},
		},
		{ expanded: false, isPartial: false },
		markerTheme,
		createToolRenderContext(),
	);

	const lines = component.render(120);
	const statsLine = getLineContaining(lines, "tok 12/34");
	expect(statsLine).toMatch(/<dim>.*tok 12\/34.*trunc.*<\/dim>/);
	expect(statsLine).not.toContain("<warning>");
});

test("static no-output child error with empty details renders without fabricated identity", async () => {
	const state = createState();
	const childSpawnTool = await makeChildSpawnTool(state);

	const component = childSpawnTool.renderResult(
		{
			content: [{ type: "text", text: "Child agent produced no output." }],
			details: {},
		},
		{ expanded: false, isPartial: false },
		theme,
		createToolRenderContext({ isError: true }),
	);
	const lines = component.render(120);

	expect(lines).toContainEqual(expect.stringContaining("💬 error"));
	expect(lines).toContainEqual(expect.stringContaining("Child agent produced no output."));
	expect(lines).not.toContainEqual(expect.stringContaining("unknown"));
});

const returnedErrorResult: SpawnRenderedResult = {
	content: [{ type: "text", text: "Child agent produced no output." }],
	details: {
		model: "mock-model",
		thinking: "high",
		truncated: false,
		outcome: "error",
		route: { status: "inherited" },
		stats: { inputTokens: 80, outputTokens: 4, turns: 2, cost: 0.5 },
	},
};

// Each case renders its error result statically and over a retained running child.
// `present` and `absent` hold for both; `staticPresent` holds for the static render only.
const errorResultRenderCases: { name: string; result: SpawnRenderedResult; present: string[]; staticPresent: string[]; absent: string[] }[] = [
	{
		name: "returned spawn error result with details renders as an error",
		result: returnedErrorResult,
		present: ["⚠ mock-model • high", "💬 error"],
		staticPresent: ["Child agent produced no output."],
		absent: ["💬 done"],
	},
	{
		name: "an aborted error result renders as aborted",
		result: {
			content: [{ type: "text", text: "child stopped" }],
			details: { model: "mock-model", thinking: "high", truncated: false, outcome: "aborted" },
		},
		present: ["✗ mock-model • high", "💬 aborted"],
		staticPresent: [],
		absent: ["💬 error"],
	},
	{
		name: "a result flagged isError renders as an error even when its details report success",
		result: {
			content: [{ type: "text", text: "flagged failure" }],
			details: { model: "mock-model", thinking: "high", truncated: false, outcome: "success" },
		},
		present: ["💬 error"],
		staticPresent: ["flagged failure"],
		absent: ["💬 done"],
	},
];

for (const { name, result, present, staticPresent, absent } of errorResultRenderCases) {
	test(`${name} statically`, async () => {
		const state = createState();
		const childSpawnTool = await makeChildSpawnTool(state);

		const lines = childSpawnTool.renderResult(result, { expanded: false, isPartial: false }, theme, createToolRenderContext({ isError: true })).render(120);
		for (const text of [...present, ...staticPresent]) {
			expect(lines).toContainEqual(expect.stringContaining(text));
		}
		for (const text of absent) {
			expect(lines).not.toContainEqual(expect.stringContaining(text));
		}
	});

	test(`${name} on a retained child`, async () => {
		const state = createState();
		const childSpawnTool = await makeChildSpawnTool(state);

		state.childSessions.set("tool-call-1", createSession([]));
		const running = childSpawnTool.renderResult(
			{ content: [], details: { model: "mock-model", thinking: "high", truncated: false, outcome: "running" } },
			{ expanded: false, isPartial: false },
			theme,
			createToolRenderContext(),
		);
		const retained = childSpawnTool.renderResult(
			result,
			{ expanded: false, isPartial: false },
			theme,
			createToolRenderContext({ lastComponent: running, isError: true }),
		);
		const lines = retained.render(120);
		expect(retained).toBe(running);
		for (const text of present) {
			expect(lines).toContainEqual(expect.stringContaining(text));
		}
		for (const text of absent) {
			expect(lines).not.toContainEqual(expect.stringContaining(text));
		}
	});
}

test("retained nested spawn preserves identity when malformed terminal details report an error", async () => {
	const state = createState();
	const childSpawnTool = await makeChildSpawnTool(state);
	const session = createSession([]);
	state.childSessions.set("tool-call-1", session);

	const component = childSpawnTool.renderResult(
		{ content: [], details: { model: "mock-model", thinking: "high", truncated: false, outcome: "running" } },
		{ expanded: false, isPartial: false },
		theme,
		createToolRenderContext(),
	);
	const sameComponent = childSpawnTool.renderResult(
		{ content: [], details: {} },
		{ expanded: false, isPartial: false },
		theme,
		createToolRenderContext({ lastComponent: component, isError: true }),
	);
	const collapsedLines = sameComponent.render(120);

	expect(sameComponent).toBe(component);
	expect(collapsedLines).toContainEqual(expect.stringContaining("⚠ mock-model • high"));
	expect(collapsedLines).toContainEqual(expect.stringContaining("💬 error"));

	const expandedComponent = childSpawnTool.renderResult(
		{ content: [], details: {} },
		{ expanded: true, isPartial: false },
		theme,
		createToolRenderContext({ expanded: true, lastComponent: sameComponent, isError: true }),
	);
	const expandedLines = expandedComponent.render(120);
	expect(expandedComponent).toBe(component);
	expect(expandedLines).toContainEqual(expect.stringContaining("⚠ mock-model • high"));
});

test("spawn result ignores malformed route and stats fields", async () => {
	const state = createState();
	const childSpawnTool = await makeChildSpawnTool(state);
	const component = childSpawnTool.renderResult(
		{
			content: [{ type: "text", text: "done" }],
			details: {
				model: "safe-model",
				thinking: "medium",
				truncated: false,
				outcome: "success",
				route: { status: "routed", group: ["review"], provider: null, modelId: 42 },
				stats: { inputTokens: "12", outputTokens: null, cost: Number.NaN },
				statsUnavailable: "yes",
			},
		},
		{ expanded: false, isPartial: false },
		theme,
		createToolRenderContext(),
	);
	const lines = component.render(120);

	expect(lines).toContainEqual(expect.stringContaining("✅ safe-model • medium"));
	expect(lines).not.toContainEqual(expect.stringContaining("review"));
	expect(lines).not.toContainEqual(expect.stringContaining("tok "));
	expect(lines).not.toContainEqual(expect.stringContaining("stats unavailable"));
});

test("nested spawn render is safe without details", async () => {
	const state = createState();
	const childSpawnTool = await makeChildSpawnTool(state);
	const session = createSession([{ role: "assistant", content: [{ type: "text", text: "hello" }] }]);
	state.childSessions.set("tool-call-1", session);

	const component = childSpawnTool.renderResult(
		{ content: [{ type: "text", text: "ignored" }], details: undefined },
		{ expanded: false, isPartial: false },
		theme,
		createToolRenderContext(),
	);

	const lines = component.render(120);
	expect(lines).toContainEqual(expect.stringContaining("hello"));
});

test("expanded nested spawn header stays within width after indent", async () => {
	const state = createState();
	const childSpawnTool = await makeChildSpawnTool(state);
	const session = createSession([{ role: "assistant", content: [{ type: "text", text: "hello" }] }]);
	state.childSessions.set("tool-call-1", session);

	const component = childSpawnTool.renderResult(
		{
			content: [{ type: "text", text: "ignored" }],
			details: { model: "model-name", thinking: "medium", truncated: false },
		},
		{ expanded: true, isPartial: false },
		theme,
		createToolRenderContext({ expanded: true }),
	);

	const lines = component.render(24);
	const headerLine = lines.find((line: string) => line.includes("model-name")) ?? "";
	expectPrefix(headerLine, " ".repeat(5));
	expect(stripAnsi(headerLine).length).toBeLessThanOrEqual(24);
});

test("nested spawn render cache preserves stable output for identical params", async () => {
	const state = createState();
	const childSpawnTool = await makeChildSpawnTool(state);
	const session = createSession([]);
	state.childSessions.set("tool-call-1", session);
	state.liveChildSessions.set("tool-call-1", session);

	const component = childSpawnTool.renderResult(
		{ content: [{ type: "text", text: "hello" }], details: { model: "m", thinking: "low", truncated: false } },
		{ expanded: false, isPartial: false },
		theme,
		createToolRenderContext(),
	);

	const first = component.render(120);
	const second = component.render(120);
	expect(second).toStrictEqual(first);
});

test("nested spawn clears cached render when showImages changes", async () => {
	const state = createState();
	const childSpawnTool = await makeChildSpawnTool(state);
	const session = createSession([
		{ role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "screenshot", arguments: {} }] },
		{
			role: "toolResult",
			toolCallId: "tc-1",
			toolName: "screenshot",
			content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
			isError: false,
		},
	]);
	state.childSessions.set("tool-call-1", session);
	// An inline image renders only on a terminal that draws images.
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
	onTestFinished(() => {
		resetCapabilitiesCache();
	});

	const component = childSpawnTool.renderResult(
		{
			content: [{ type: "text", text: "ignored" }],
			details: { model: "mock-model", thinking: "medium", truncated: false },
		},
		{ expanded: true, isPartial: false },
		theme,
		createToolRenderContext({ expanded: true, showImages: true }),
	);
	const linesWithImages = component.render(120);

	const sameComponent = childSpawnTool.renderResult(
		{
			content: [{ type: "text", text: "ignored" }],
			details: { model: "mock-model", thinking: "medium", truncated: false },
		},
		{ expanded: true, isPartial: false },
		theme,
		createToolRenderContext({ expanded: true, showImages: false, lastComponent: component }),
	);
	const linesWithoutImages = sameComponent.render(120);

	expect(sameComponent).toBe(component);
	expect(linesWithImages).toContainEqual(expect.stringContaining("iVBORw0KGgo="));
	expect(linesWithoutImages).toContainEqual(expect.stringContaining("[Image: [image/png]]"));
	expect(linesWithoutImages).not.toContainEqual(expect.stringContaining("iVBORw0KGgo="));
});

test("nested spawn rerenders when stats become unavailable", async () => {
	const state = createState();
	const childSpawnTool = await makeChildSpawnTool(state);
	const session = createSession([{ role: "assistant", content: [{ type: "text", text: "hello" }] }]);
	state.childSessions.set("tool-call-1", session);

	const component = childSpawnTool.renderResult(
		{
			content: [{ type: "text", text: "ignored" }],
			details: { model: "mock-model", thinking: "medium", truncated: false },
		},
		{ expanded: false, isPartial: false },
		theme,
		createToolRenderContext(),
	);
	const before = component.render(120);
	expect(before).not.toContainEqual(expect.stringContaining("stats unavailable"));

	const sameComponent = childSpawnTool.renderResult(
		{
			content: [{ type: "text", text: "ignored" }],
			details: { model: "mock-model", thinking: "medium", truncated: false, outcome: "success", statsUnavailable: true },
		},
		{ expanded: false, isPartial: false },
		theme,
		createToolRenderContext({ lastComponent: component }),
	);
	const after = sameComponent.render(120);

	expect(sameComponent).toBe(component);
	expect(after).toContainEqual(expect.stringContaining("stats unavailable"));
	expect(after).not.toContainEqual(expect.stringContaining("initializing"));
});

const collapsedStatsCases = [
	{
		name: "collapsed spawn stats show unavailable text when stats are marked unavailable",
		stats: false,
		statsUnavailable: true,
		present: ["stats unavailable"],
		absent: ["tok 12/34"],
	},
	{
		name: "collapsed spawn stats show figures when stats are available",
		stats: true,
		statsUnavailable: false,
		present: ["tok 12/34"],
		absent: ["stats unavailable"],
	},
];

for (const { name, stats, statsUnavailable, present, absent } of collapsedStatsCases) {
	test(name, async () => {
		const state = createState();
		const childSpawnTool = await makeChildSpawnTool(state);
		state.childSessions.set("tool-call-1", createSession([]));
		const component = childSpawnTool.renderResult(
			{
				content: [],
				details: {
					model: "mock-model",
					thinking: "medium",
					truncated: false,
					outcome: "success",
					...(stats ? { stats: { inputTokens: 12, outputTokens: 34, turns: 2, cost: 0.125 } } : {}),
					...(statsUnavailable ? { statsUnavailable: true } : {}),
				},
			},
			{ expanded: false, isPartial: false },
			theme,
			createToolRenderContext(),
		);
		const lines = component.render(120);
		for (const text of present) {
			expect(lines).toContainEqual(expect.stringContaining(text));
		}
		for (const text of absent) {
			expect(lines).not.toContainEqual(expect.stringContaining(text));
		}
	});
}

const stopReasonOutcomeCases = [
	{
		name: "a retained child whose last stop reason is error renders the aborted outcome of its final result",
		outcome: "aborted",
		isError: true,
		present: "💬 aborted",
		absent: "💬 error",
	},
	{
		name: "a retained running child whose last stop reason is error renders error",
		outcome: "running",
		isError: false,
		present: "💬 error",
		absent: "💬 aborted",
	},
];

for (const { name, outcome, isError, present, absent } of stopReasonOutcomeCases) {
	test(name, async () => {
		const state = createState();
		const childSpawnTool = await makeChildSpawnTool(state);
		state.childSessions.set(
			"tool-call-1",
			createSession([{ role: "assistant", content: [{ type: "text", text: "partial" }], stopReason: "error", errorMessage: "provider failed" }]),
		);
		const lines = childSpawnTool
			.renderResult(
				{ content: [], details: { model: "mock-model", thinking: "high", truncated: false, outcome } },
				{ expanded: false, isPartial: false },
				theme,
				createToolRenderContext({ isError }),
			)
			.render(120);
		expect(lines).toContainEqual(expect.stringContaining(present));
		expect(lines).not.toContainEqual(expect.stringContaining(absent));
	});
}

test.each([false, true])("progress warning, recovery and retry render in nested and fallback views (expanded=%s)", async (expanded) => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
	onTestFinished(() => {
		vi.useRealTimers();
	});
	for (const nested of [false, true]) {
		const state = createState();
		const tool = await makeChildSpawnTool(state);
		if (nested) {
			state.childSessions.set("tool-call-1", createSession([]));
		}
		const progress = { phase: "tool", elapsedMs: 10000, quietMs: 9000, activeTools: [{ toolCallId: "t", toolName: "read" }], warning: true, staleMs: 5000 };
		const details = { model: "m", thinking: "medium", truncated: false, outcome: "running", progress };
		const render = (value: unknown, lastComponent?: ReturnType<typeof tool.renderResult>) =>
			tool.renderResult({ content: [], details: value }, { expanded, isPartial: true }, theme, createToolRenderContext({ lastComponent }));
		const first = render(details);
		expect(first.render(160).join("\n")).toMatch(/◐ quiet 9s.*read/);
		expect(first.render(160).join("\n")).not.toContain("failed");
		const resumed = render({ ...details, progress: { ...progress, warning: false, quietMs: 0 } }, first);
		expect(resumed.render(160).join("\n")).not.toContain("◐ quiet");
		const retry = render(
			{ ...details, progress: { ...progress, phase: "retry", warning: false, retry: { attempt: 2, maxAttempts: 3, remainingDelayMs: 4000 } } },
			resumed,
		);
		expect(retry.render(160).join("\n")).toContain("↻ retry 2/3 in 4s");
		const done = render({ ...details, outcome: "success" }, retry);
		expect(done.render(160).join("\n")).not.toMatch(/quiet/);
		for (const component of [first, resumed, retry, done]) {
			if (component instanceof NestedAgentSessionComponent) {
				component.dispose();
			}
		}
	}
});

test("running child shows live age and refreshes without events", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const state = createState();
	const tool = await makeChildSpawnTool(state);
	const session = createSession([]);
	state.childSessions.set("tool-call-1", session);
	state.liveChildSessions.set("tool-call-1", session);
	const component = tool.renderResult(
		{
			content: [],
			details: {
				model: "m",
				thinking: "medium",
				outcome: "running",
				progress: { phase: "tool", quietMs: 3000, elapsedMs: 72000, warning: false, activeTools: [{ toolCallId: "1", toolName: "rg" }] },
			},
		},
		{ expanded: false, isPartial: true },
		theme,
		createToolRenderContext(),
	);
	const first = stripAnsi(component.render(120).join("\n"));
	expect(first).toContain("● rg · active 3s ago · 1m12s");
	expect(first).not.toContain("At last update:");
	vi.advanceTimersByTime(5000);
	expect(stripAnsi(component.render(120).join("\n"))).toContain("active 8s ago");
});

test("running progress line renders at narrow widths", async () => {
	const state = createState();
	const tool = await makeChildSpawnTool(state);
	state.childSessions.set("tool-call-1", createSession([]));
	const component = tool.renderResult(
		{
			content: [],
			details: {
				model: "m",
				thinking: "medium",
				outcome: "running",
				progress: { phase: "tool", quietMs: 3000, elapsedMs: 72000, warning: false, activeTools: [{ toolCallId: "1", toolName: "rg" }] },
			},
		},
		{ expanded: false, isPartial: true },
		theme,
		createToolRenderContext(),
	);
	for (const width of [40, 60]) {
		const lines = component.render(width).map(stripAnsi);
		expect(lines.join("\n")).toContain("● rg · active 3s ago");
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	}
});

test("completion removes the live progress line and releases the ticker", async () => {
	const state = createState();
	const tool = await makeChildSpawnTool(state);
	state.childSessions.set("tool-call-1", createSession([]));
	const progress = { phase: "tool", quietMs: 3000, elapsedMs: 72000, warning: false, activeTools: [{ toolCallId: "1", toolName: "rg" }] };
	const before = spawnProgressTicker.size();
	const running = tool.renderResult(
		{ content: [], details: { model: "m", thinking: "medium", outcome: "running", progress } },
		{ expanded: false, isPartial: true },
		theme,
		createToolRenderContext(),
	);
	expect(stripAnsi(running.render(120).join("\n"))).toContain("● rg");
	expect(spawnProgressTicker.size()).toBe(before + 1);
	const done = tool.renderResult(
		{ content: [], details: { model: "m", thinking: "medium", outcome: "success", progress } },
		{ expanded: false, isPartial: false },
		theme,
		createToolRenderContext({ lastComponent: running }),
	);
	expect(stripAnsi(done.render(120).join("\n"))).not.toContain("● rg");
	expect(spawnProgressTicker.size()).toBe(before);
});

test("staleMs from the child result drives the quiet line; 0 never shows it", async () => {
	const state = createState();
	const tool = await makeChildSpawnTool(state);
	state.childSessions.set("tool-call-1", createSession([]));
	const progress = { phase: "tool", quietMs: 400000, elapsedMs: 410000, warning: true, activeTools: [{ toolCallId: "1", toolName: "rg" }] };
	const render = (staleMs: number) =>
		tool.renderResult(
			{ content: [], details: { model: "m", thinking: "medium", outcome: "running", progress: { ...progress, staleMs } } },
			{ expanded: false, isPartial: true },
			theme,
			createToolRenderContext(),
		);
	expect(stripAnsi(render(0).render(120).join("\n"))).not.toContain("quiet");
	expect(stripAnsi(render(0).render(120).join("\n"))).toContain("● rg");
	expect(stripAnsi(render(300000).render(120).join("\n"))).toContain("◐ quiet 6m40s");
	expect(stripAnsi(render(500000).render(120).join("\n"))).not.toContain("quiet");
});

test.each([false, true])("inline telemetry is explicitly a last-update snapshot after silence (expanded=%s)", async (expanded) => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
	onTestFinished(() => {
		vi.useRealTimers();
	});
	for (const nested of [false, true]) {
		const state = createState();
		const tool = await makeChildSpawnTool(state);
		if (nested) {
			state.childSessions.set("tool-call-1", createSession([]));
		}
		const component = tool.renderResult(
			{
				content: [],
				details: {
					model: "m",
					thinking: "medium",
					outcome: "running",
					progress: {
						phase: "retry",
						elapsedMs: 12000,
						quietMs: 0,
						warning: false,
						activeTools: [],
						retry: { attempt: 1, maxAttempts: 3, remainingDelayMs: 4000 },
					},
				},
			},
			{ expanded, isPartial: true },
			theme,
			createToolRenderContext(),
		);
		// The fallback (no owned monitor) advances from receipt; the static fallback view stays at its last update.
		vi.advanceTimersByTime(1000);
		expect(component.render(200).join("\n")).toContain(nested ? "↻ retry 1/3 in 3s · 13s" : "↻ retry 1/3 in 4s · 12s");
		vi.advanceTimersByTime(119000);
		// Once the backoff has elapsed the live view is neutral, never a frozen or "in 0s" countdown.
		expect(component.render(200).join("\n")).toContain(nested ? "↻ retry 1/3 · awaiting attempt · 2m12s" : "↻ retry 1/3 in 4s · 12s");
		expect(component.render(200).join("\n")).not.toContain("in 0s");
		// Only the nested component owns a ticker subscription; the fallback is a static Text.
		if (component instanceof NestedAgentSessionComponent) {
			component.dispose();
		}
	}
});

test.each([null, {}, { phase: "evil" }, { phase: "tool", elapsedMs: -1, quietMs: Infinity, warning: true, activeTools: [null] }])(
	"malformed persisted progress degrades safely: %j",
	async (progress) => {
		const tool = await makeChildSpawnTool(createState());
		const component = tool.renderResult(
			{ content: [{ type: "text", text: "original" }], details: { model: "m", thinking: "medium", progress } },
			{ expanded: false, isPartial: false },
			theme,
			createToolRenderContext(),
		);
		expect(component.render(120).join("\n")).toContain("original");
		expect(component.render(120).join("\n")).not.toContain("no activity observed");
	},
);

test("a stale rebuild releases the shared ticker subscription", async () => {
	vi.useFakeTimers();
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const state = createState();
	const tool = await makeChildSpawnTool(state);
	const session = createSession([]);
	state.childSessions.set("tool-call-1", session);
	state.liveChildSessions.set("tool-call-1", session);
	const progress = { phase: "tool", quietMs: 0, elapsedMs: 1000, warning: false, activeTools: [] };
	const before = spawnProgressTicker.size();
	tool.renderResult(
		{ content: [], details: { model: "m", thinking: "medium", outcome: "running", progress } },
		{ expanded: false, isPartial: true },
		theme,
		createToolRenderContext(),
	);
	expect(spawnProgressTicker.size()).toBe(before + 1);
	// The child is no longer live (completed or replaced): the next ticker-driven frame goes stale and rebuilds.
	state.liveChildSessions.delete("tool-call-1");
	vi.advanceTimersByTime(1000);
	getSingletons().frameScheduler.flushNow();
	expect(spawnProgressTicker.size()).toBe(before);
});

test("the static fallback fits its progress line to the render width", async () => {
	const state = createState();
	const tool = await makeChildSpawnTool(state);
	const progress = { phase: "tool", quietMs: 3000, elapsedMs: 72000, warning: false, staleMs: 0, activeTools: [{ toolCallId: "1", toolName: "rg" }] };
	const component = tool.renderResult(
		{ content: [], details: { model: "m", thinking: "medium", outcome: "running", progress } },
		{ expanded: false, isPartial: true },
		theme,
		createToolRenderContext(),
	);
	for (const width of [30, 60]) {
		for (const line of component.render(width).map(stripAnsi)) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	}
	// The progress line is fitted to the width: its head and age stay on one row and nothing wraps onto a second.
	const rows = component.render(30).map(stripAnsi);
	expect(rows.filter((row) => row.includes("● rg"))).toHaveLength(1);
	expect(rows.some((row) => row.includes("1m12s"))).toBe(false);
});
