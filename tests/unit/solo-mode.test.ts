/**
 * Solo mode (#256): spawn blocked at call time while solo is on.
 * Drives the real host paths: command, shortcut, settings, frontmatter,
 * branch rehydration, and the composed `tool_call` handlers.
 */

import { beforeAll, beforeEach, expect, test, vi } from "vitest";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import registerSchematic from "../../index.js";
import { resolveToggleEnabled } from "../../toggle/feature.js";
import { soloFeature } from "../../toggle/solo.js";
import { callHandlers, createCommandContext, createUIContext, emitAll, registerReadonlyPI, testWithDir, tmpDir, uiCommandContext } from "./helpers.js";
import { createBeforeAgentStartEvent, createTestHost, getCommand, getHostRecords, getOnlyHandler, getShortcut, type TestPI } from "./test-host.js";
import { isRecord } from "../assertions.js";

let isolatedAgentDir: string;
beforeAll(async () => {
	isolatedAgentDir = await tmpDir();
	return () => rm(isolatedAgentDir, { recursive: true, force: true });
});
beforeEach(() => {
	vi.stubEnv("PI_CODING_AGENT_DIR", isolatedAgentDir);
});

async function contextMessages(pi: TestPI, ctx: unknown): Promise<Record<string, unknown>[]> {
	const [result] = await callHandlers(pi, "context", { messages: [] }, ctx);
	if (result === undefined) {
		return [];
	}
	if (!isRecord(result) || !Array.isArray(result.messages) || !result.messages.every(isRecord)) {
		throw new Error("The context handler returned no messages.");
	}
	return result.messages;
}

function soloNudges(messages: readonly Record<string, unknown>[]): Record<string, unknown>[] {
	return messages.filter((m) => m.customType === "pi-schematic-solo-nudge");
}

function sessionCtx(sessionManager: SessionManager): ExtensionContext {
	return createCommandContext({
		hasUI: true,
		ui: createUIContext({ notify: vi.fn(), setStatus: vi.fn(), setWidget: vi.fn(), addAutocompleteProvider: vi.fn() }),
		sessionManager,
		getContextUsage: () => undefined,
		isIdle: () => true,
		isProjectTrusted: () => true,
	});
}

const resolveSolo = (branch: unknown[], flag: unknown, settings: boolean | undefined) =>
	resolveToggleEnabled(
		soloFeature,
		branch,
		() => flag,
		() => settings,
	);
const soloEntry = (enabled: unknown) => [{ type: "custom", customType: "pi-schematic-solo", data: { enabled } }];

test("solo resolution: branch entry beats flag and settings", () => {
	expect(resolveSolo(soloEntry(false), true, true)).toBe(false);
	expect(resolveSolo(soloEntry(true), undefined, undefined)).toBe(true);
});

test("/solo toggles spawn blocking, persists entry, and nudges once per toggle", async () => {
	const { pi, toolCall } = await registerReadonlyPI();
	const ctx = uiCommandContext();
	const spawn = () => toolCall({ toolName: "spawn", input: {} }, {});

	expect(await spawn()).toBeUndefined();
	await getCommand(pi, "solo").handler("", ctx);
	const blocked = await spawn();
	expect(blocked?.block).toBe(true);
	expect(blocked?.reason).toBe("Solo mode: spawn is blocked. Do the work directly in this session.");
	expect(blocked?.reason).not.toMatch(/\/solo|\/readonly|\/handoff/);
	expect(blocked).not.toHaveProperty("terminate");
	expect(getHostRecords(pi).appendedEntries.filter((e) => e.customType === "pi-schematic-solo")).toStrictEqual([
		expect.objectContaining({ data: { enabled: true } }),
	]);

	const first = await contextMessages(pi, { getContextUsage: () => ({ percent: 10 }) });
	expect(soloNudges(first)).toHaveLength(1);
	expect(soloNudges(first)[0]?.content).toBe("[solo] enabled — spawn blocked; do the work directly in this session.");
	expect(String(soloNudges(first)[0]?.content)).not.toMatch(/\/solo|\/readonly|\/handoff/);
	expect(await contextMessages(pi, { getContextUsage: () => ({ percent: 10 }) })).toHaveLength(0);

	await getCommand(pi, "solo").handler("", ctx);
	expect(await spawn()).toBeUndefined();
	const off = await contextMessages(pi, { getContextUsage: () => ({ percent: 10 }) });
	expect(soloNudges(off)[0]?.content).toBe("[solo] disabled — spawn is available again.");
	expect(String(soloNudges(off)[0]?.content)).not.toMatch(/\/solo|\/readonly|\/handoff/);
});

test("readonly on, solo off: spawn allowed, writes blocked", async () => {
	const { pi, toolCall } = await registerReadonlyPI();
	await getCommand(pi, "readonly").handler("", uiCommandContext());
	expect(await toolCall({ toolName: "spawn", input: {} }, {})).toBeUndefined();
	expect((await toolCall({ toolName: "write", input: { path: "/tmp/x", content: "x" } }, {}))?.block).toBe(true);
});

test("solo on, readonly off: spawn blocked, writes allowed", async () => {
	const { pi, toolCall } = await registerReadonlyPI();
	await getCommand(pi, "solo").handler("", uiCommandContext());
	expect((await toolCall({ toolName: "spawn", input: {} }, {}))?.reason).toBe("Solo mode: spawn is blocked. Do the work directly in this session.");
	expect(await toolCall({ toolName: "write", input: { path: "/tmp/x", content: "x" } }, {})).toBeUndefined();
});

test("both on: spawn and writes blocked; readonly off again frees writes only", async () => {
	const { pi, toolCall } = await registerReadonlyPI();
	const ctx = uiCommandContext();
	await getCommand(pi, "readonly").handler("", ctx);
	await getCommand(pi, "solo").handler("", ctx);
	expect((await toolCall({ toolName: "spawn", input: {} }, {}))?.block).toBe(true);
	expect((await toolCall({ toolName: "write", input: { path: "/tmp/x", content: "x" } }, {}))?.block).toBe(true);
	await getCommand(pi, "readonly").handler("", ctx);
	expect((await toolCall({ toolName: "spawn", input: {} }, {}))?.block).toBe(true);
	expect(await toolCall({ toolName: "write", input: { path: "/tmp/x", content: "x" } }, {})).toBeUndefined();
});

test("solo shortcut only toggles while idle", async () => {
	const { pi, toolCall } = await registerReadonlyPI();
	const shortcut = getShortcut(pi, "ctrl+shift+s");

	await shortcut.handler(uiCommandContext({ isIdle: () => false }));
	expect(await toolCall({ toolName: "spawn", input: {} }, {})).toBeUndefined();

	await shortcut.handler(uiCommandContext({ isIdle: () => true }));
	expect((await toolCall({ toolName: "spawn", input: {} }, {}))?.block).toBe(true);
});

test("settings solo:true starts solo at session_start", async () => {
	const pi = await createTestHost(registerSchematic, { settings: { "pi-schematic": { solo: true } } });
	const ctx = sessionCtx(SessionManager.inMemory(process.cwd()));
	await emitAll(pi, "session_start", { type: "session_start", reason: "resume" }, ctx);
	const results = await callHandlers(pi, "tool_call", { type: "tool_call", toolName: "spawn", toolCallId: "s1", input: {} }, {});
	expect(results.some((r) => isRecord(r) && r.block === true && r.reason === "Solo mode: spawn is blocked. Do the work directly in this session.")).toBe(true);
	expect(soloNudges(await contextMessages(pi, { getContextUsage: () => undefined }))).toHaveLength(1);
});

test("session_tree OFF emits no solo nudge", async () => {
	const pi = await createTestHost(registerSchematic);
	const sessionManager = SessionManager.inMemory(process.cwd());
	sessionManager.appendCustomEntry("pi-schematic-solo", { enabled: true });
	const ctx = sessionCtx(sessionManager);
	await emitAll(pi, "session_start", { type: "session_start", reason: "resume" }, ctx);
	sessionManager.appendCustomEntry("pi-schematic-solo", { enabled: false });
	await emitAll(pi, "session_tree", { type: "session_tree" }, ctx);
	const after = await callHandlers(pi, "tool_call", { type: "tool_call", toolName: "spawn", toolCallId: "s2", input: {} }, {});
	expect(after.some((r) => isRecord(r) && r.block === true)).toBe(false);
	expect(soloNudges(await contextMessages(pi, { getContextUsage: () => undefined }))).toHaveLength(0);
});

testWithDir("frontmatter solo:true blocks spawn and notifies", async ({ dir }) => {
	const filePath = join(dir, "solo-prompt.md");
	await writeFile(filePath, '---\nsolo: true\ndescription: "Test"\n---\n\nBody.\n');
	const { pi, toolCall } = await registerReadonlyPI();
	const notifications: { message: string; level: string | undefined }[] = [];
	const ctx = createCommandContext({
		hasUI: true,
		ui: createUIContext({
			notify: (message, level) => notifications.push({ message, level }),
			setStatus: vi.fn(),
			setWidget: vi.fn(),
		}),
		getContextUsage: () => undefined,
		isProjectTrusted: () => true,
	});
	pi.setCommands([
		{
			name: "solo-prompt",
			source: "prompt" as const,
			description: "Test prompt",
			sourceInfo: { path: filePath, source: "test", scope: "temporary" as const, origin: "top-level" as const },
		},
	]);
	await getOnlyHandler(pi, "input")({ type: "input", text: "/solo-prompt", source: "interactive" }, ctx);
	await getOnlyHandler(pi, "before_agent_start")(createBeforeAgentStartEvent({ skills: [] }), ctx);
	expect((await toolCall({ toolName: "spawn", input: {} }, {}))?.block).toBe(true);
	expect(notifications.some((n) => n.message === "Solo mode enabled via `/solo-prompt` frontmatter")).toBe(true);
});
