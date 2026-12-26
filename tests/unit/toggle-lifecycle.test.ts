/**
 * Generic toggle lifecycle for non-readonly features (#255 phase C2).
 *
 * Drives a second, inverse-polarity feature through the same host paths as
 * readonly: pure resolution, settings rehydration, command/nudge, frontmatter,
 * and the lost-successor rearm shared with readonly.
 */

import { beforeAll, beforeEach, expect, test, vi } from "vitest";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager, type ContextUsage, type ExtensionAPI, type ExtensionContext, type InputEvent } from "@earendil-works/pi-coding-agent";
import registerSchematic from "../../index.js";
import {
	findBranchToggleValue,
	readToggleSetting,
	resolveToggleEnabled,
	toggleEntryCustomType,
	toggleStatusKey,
	readonlyFeature,
	type ToggleFeature,
} from "../../toggle-features.js";
import type { SchematicState } from "../../state.js";
import { REASON_SUCCESSOR_NOT_PERSISTED } from "../../handoff/copy.js";
import {
	callHandlers,
	createCommandContext,
	createExtensionContext,
	createModelRegistry,
	createToolContext,
	createUIContext,
	emitAll,
	handoffToolResult,
	recordOf,
	testModel,
	testWithDir,
	tmpDir,
	turnEndEvent,
} from "./helpers.js";
import { createBeforeAgentStartEvent, createTestHost, getCommand, getHostRecords, getOnlyHandler, getTool, type TestPI } from "./test-host.js";
import { assertPresent, assertString, isRecord } from "../assertions.js";
import { bumpMtimeForCacheReread } from "../cache-reread.js";

// ── Feature fixture ────────────────────────────────────────────────

interface TestToggleState extends SchematicState {
	testToggleEnabled?: boolean;
}

const testFeature: ToggleFeature = {
	id: "testtoggle",
	flagName: "disable-testtoggle",
	flagEnabledValue: false,
	flagDescription: "Disable testtoggle",
	commandName: "testtoggle-toggle",
	commandDescription: "Toggle testtoggle",
	settingsKey: "testtoggle",
	frontmatterKey: "testtoggle",
	defaultEnabled: true,
	isEnabled: (s) => (s as TestToggleState).testToggleEnabled === true,
	setEnabled: (s, v) => {
		(s as unknown as TestToggleState).testToggleEnabled = v;
	},
	labels: { enabled: "[testtoggle] enabled", disabled: "[testtoggle] disabled", status: "testtoggle" },
	nudge: () => "TESTTOGGLE_NUDGE",
	rehydrateNudge: (s) => (s as TestToggleState).testToggleEnabled !== true,
};

// Feature whose id differs from its frontmatter key: warnings must name the key.
const aliasedFeature: ToggleFeature = {
	...testFeature,
	id: "aliased",
	flagName: "disable-aliased",
	flagDescription: "Disable aliased",
	commandName: "aliased-toggle",
	commandDescription: "Toggle aliased",
	settingsKey: "aliased",
	frontmatterKey: "alias-key",
	labels: { enabled: "[aliased] enabled", disabled: "[aliased] disabled", status: "aliased" },
};

const bothFactory = (pi: ExtensionAPI) => {
	registerSchematic(pi, [readonlyFeature, testFeature]);
};
const testOnlyFactory = (pi: ExtensionAPI) => {
	registerSchematic(pi, [testFeature]);
};
const aliasedFactory = (pi: ExtensionAPI) => {
	registerSchematic(pi, [readonlyFeature, aliasedFeature]);
};

function makeHost(settings?: Record<string, unknown>, factory: (pi: ExtensionAPI) => void = bothFactory): Promise<TestPI> {
	return createTestHost(factory, settings === undefined ? {} : { settings });
}

// ── Context helpers ────────────────────────────────────────────────

interface RecordedNotification {
	message: string;
	level: string | undefined;
}

function recordingUI(notifications: RecordedNotification[]) {
	return createUIContext({
		notify: (message, level) => {
			notifications.push({ message, level });
		},
		setStatus: vi.fn(),
		setWidget: vi.fn(),
		addAutocompleteProvider: vi.fn(),
	});
}

function ctxBase(
	notifications: RecordedNotification[],
	overrides: {
		sessionManager?: SessionManager;
		usage?: ContextUsage;
		abort?: () => void;
		isIdle?: () => boolean;
		model?: ExtensionContext["model"];
		modelRegistry?: ExtensionContext["modelRegistry"];
	} = {},
) {
	return {
		hasUI: true,
		ui: recordingUI(notifications),
		getContextUsage: () => overrides.usage,
		model: overrides.model,
		modelRegistry: overrides.modelRegistry ?? undefined,
		isIdle: overrides.isIdle ?? (() => true),
		isProjectTrusted: () => true,
		sessionManager: overrides.sessionManager ?? SessionManager.inMemory(process.cwd()),
		...(overrides.abort === undefined ? {} : { abort: overrides.abort }),
	};
}

function makeCtx(
	notifications: RecordedNotification[] = [],
	overrides: {
		sessionManager?: SessionManager;
		usage?: ContextUsage;
		abort?: () => void;
		isIdle?: () => boolean;
		model?: ExtensionContext["model"];
		modelRegistry?: ExtensionContext["modelRegistry"];
	} = {},
) {
	return createCommandContext(ctxBase(notifications, overrides));
}

async function startSession(pi: TestPI, ctx: ExtensionContext): Promise<void> {
	await emitAll(pi, "session_start", { type: "session_start", reason: "resume" }, ctx);
}

async function writeBlocked(pi: TestPI): Promise<boolean> {
	const results = await callHandlers(pi, "tool_call", { type: "tool_call", toolName: "write", toolCallId: "w1", input: { path: "/tmp/x", content: "x" } }, {});
	return results.some((result) => isRecord(result) && result.block === true);
}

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

function toggleNudges(messages: readonly Record<string, unknown>[]): Record<string, unknown>[] {
	return messages.filter((message) => typeof message.customType === "string" && message.customType.endsWith("-nudge"));
}

function toggleNudgeTypes(messages: readonly Record<string, unknown>[]): unknown[] {
	return toggleNudges(messages).map((message) => message.customType);
}

function invalidSettingsWarnings(notifications: readonly RecordedNotification[]): RecordedNotification[] {
	return notifications.filter((n) => n.message.includes("Invalid pi-schematic settings"));
}

function appendedData(pi: TestPI, customType: string): unknown[] {
	return getHostRecords(pi)
		.appendedEntries.filter((entry) => entry.customType === customType)
		.map((entry) => entry.data);
}

// ── A. Pure resolver ───────────────────────────────────────────────

const entry = (id: string, enabled: unknown) => ({ type: "custom", customType: `pi-schematic-${id}`, data: { enabled } });

function resolveWith(feature: ToggleFeature, branch: readonly unknown[], flag: unknown, settings: boolean | undefined): boolean {
	return resolveToggleEnabled(
		feature,
		branch,
		() => flag,
		() => settings,
	);
}

test("A1 branch entry beats flag for readonly", () => {
	expect(resolveWith(readonlyFeature, [entry("readonly", false)], true, true)).toBe(false);
});

test("A1 latest branch entry wins for readonly", () => {
	expect(resolveWith(readonlyFeature, [entry("readonly", true), entry("readonly", false)], undefined, undefined)).toBe(false);
});

test("A1 malformed branch entries resolve false without consulting flag or settings", () => {
	for (const data of [null, { enabled: "yes" }]) {
		const getFlag = vi.fn(() => true);
		const getSettings = vi.fn(() => true);
		const branch = [{ type: "custom", customType: "pi-schematic-readonly", data }];
		expect(resolveToggleEnabled(readonlyFeature, branch, getFlag, getSettings)).toBe(false);
		expect(getFlag).not.toHaveBeenCalled();
		expect(getSettings).not.toHaveBeenCalled();
	}
});

test("A1 non-object branch entries fall through to flag then settings", () => {
	const branch: unknown[] = [null, "string", 42];
	expect(resolveWith(readonlyFeature, branch, true, undefined)).toBe(true);
	expect(resolveWith(readonlyFeature, branch, undefined, true)).toBe(true);
	expect(resolveWith(readonlyFeature, branch, undefined, undefined)).toBe(false);
});

test("A1 wrong customType falls through to flag", () => {
	expect(resolveWith(readonlyFeature, [{ type: "custom", customType: "pi-schematic-other", data: { enabled: false } }], true, undefined)).toBe(true);
});

test("A2 flag undefined and settings true enables readonly", () => {
	expect(resolveWith(readonlyFeature, [], undefined, true)).toBe(true);
});

test("A2 flag true beats settings false for readonly", () => {
	expect(resolveWith(readonlyFeature, [], true, false)).toBe(true);
});

test("A2 flag false beats settings true for readonly", () => {
	expect(resolveWith(readonlyFeature, [], false, true)).toBe(false);
});

test("A2 flag and settings absent falls back to readonly default false", () => {
	expect(resolveWith(readonlyFeature, [], undefined, undefined)).toBe(false);
});

test("A3 inverse feature defaults from settings then default", () => {
	expect(resolveWith(testFeature, [], undefined, undefined)).toBe(true);
	expect(resolveWith(testFeature, [], undefined, false)).toBe(false);
});

test("A3 inverse flag values invert", () => {
	expect(resolveWith(testFeature, [], false, undefined)).toBe(true);
	expect(resolveWith(testFeature, [], true, undefined)).toBe(false);
});

test("A3 branch false beats inverse flag false", () => {
	expect(resolveWith(testFeature, [entry("testtoggle", false)], false, undefined)).toBe(false);
});

test("A4 readToggleSetting valid, absent and invalid shapes", () => {
	expect(readToggleSetting({ "pi-schematic": { readonly: true } }, readonlyFeature)).toStrictEqual({ kind: "valid", value: true });
	expect(readToggleSetting({}, readonlyFeature)).toStrictEqual({ kind: "absent" });
	expect(readToggleSetting({ "pi-schematic": {} }, readonlyFeature)).toStrictEqual({ kind: "absent" });
	expect(readToggleSetting({ "pi-schematic": true }, readonlyFeature)).toStrictEqual({ kind: "invalid", invalidKind: "namespace" });
	expect(readToggleSetting({ "pi-schematic": { readonly: "yes" } }, readonlyFeature)).toStrictEqual({
		kind: "invalid",
		invalidKind: "value",
		settingsKey: "readonly",
	});
});

test("A4 readToggleSetting leaves other keys unaffected", () => {
	expect(readToggleSetting({ "pi-schematic": { readonly: true } }, testFeature)).toStrictEqual({ kind: "absent" });
	expect(readToggleSetting(true, readonlyFeature)).toStrictEqual({ kind: "invalid", invalidKind: "namespace" });
});

test("A5 readonly feature config sanity", () => {
	expect(toggleEntryCustomType("readonly")).toBe("pi-schematic-readonly");
	expect(readonlyFeature.labels.status).toContain("readonly");
	expect(findBranchToggleValue([entry("readonly", true)], "readonly")).toBe(true);
	expect(findBranchToggleValue([entry("readonly", false)], "testtoggle")).toBeUndefined();
});

// ── B. Host settings ───────────────────────────────────────────────

test("B settings readonly true activates readonly at session_start", async () => {
	const pi = await makeHost({ "pi-schematic": { readonly: true } });
	await startSession(pi, makeCtx());
	expect(await writeBlocked(pi)).toBe(true);
	const messages = await contextMessages(pi, { getContextUsage: () => ({ percent: 40 }) });
	expect(toggleNudgeTypes(messages)).toContain("pi-schematic-readonly-nudge");
});

test("B settings testtoggle false resolves disabled before the command flips it", async () => {
	const pi = await makeHost({ "pi-schematic": { testtoggle: false } });
	const notifications: RecordedNotification[] = [];
	const ctx = makeCtx(notifications);
	await startSession(pi, ctx);
	await getCommand(pi, "testtoggle-toggle").handler("", ctx);
	expect(notifications).toContainEqual({ message: "[testtoggle] enabled", level: "info" });
});

// ── C. Invalid settings warnings ───────────────────────────────────

test("C invalid namespace warns once across repeated rehydration", async () => {
	const pi = await makeHost({ "pi-schematic": true });
	const notifications: RecordedNotification[] = [];
	const ctx = makeCtx(notifications);
	await startSession(pi, ctx);
	expect(invalidSettingsWarnings(notifications)).toHaveLength(1);
	await startSession(pi, ctx);
	await emitAll(pi, "session_tree", { type: "session_tree" }, ctx);
	expect(invalidSettingsWarnings(notifications)).toHaveLength(1);
});

test("C invalid settings warning survives reload recreation but not a new session", async () => {
	const settings = { "pi-schematic": true };
	const sessionManager = SessionManager.inMemory(process.cwd());
	const pi = await makeHost(settings);
	const notifications: RecordedNotification[] = [];
	await startSession(pi, makeCtx(notifications, { sessionManager }));
	expect(invalidSettingsWarnings(notifications)).toHaveLength(1);
	// Real pi appendEntry persists to the session; the test host only records it, so mirror the marker into the shared session.
	const [marker] = appendedData(pi, "pi-schematic-settings-warning");
	expect(isRecord(marker) && marker.sessionId).toBe(sessionManager.getSessionId());
	sessionManager.appendCustomEntry("pi-schematic-settings-warning", marker);
	const reloaded = await makeHost(settings);
	const reloadedNotifications: RecordedNotification[] = [];
	await startSession(reloaded, makeCtx(reloadedNotifications, { sessionManager }));
	expect(invalidSettingsWarnings(reloadedNotifications)).toHaveLength(0);
	const fresh = await makeHost(settings);
	const freshNotifications: RecordedNotification[] = [];
	await startSession(fresh, makeCtx(freshNotifications));
	expect(invalidSettingsWarnings(freshNotifications)).toHaveLength(1);
});

test("C settings warning repeats in a forked session carrying a copied marker", async () => {
	const settings = { "pi-schematic": true };
	const parent = SessionManager.inMemory(process.cwd());
	const pi = await makeHost(settings);
	const notifications: RecordedNotification[] = [];
	await startSession(pi, makeCtx(notifications, { sessionManager: parent }));
	expect(invalidSettingsWarnings(notifications)).toHaveLength(1);
	const [marker] = appendedData(pi, "pi-schematic-settings-warning");
	assertPresent(marker);
	// A fork copies entries into a new session file under a new session ID.
	const forked = SessionManager.inMemory(process.cwd());
	forked.appendCustomEntry("pi-schematic-settings-warning", marker);
	expect(forked.getSessionId()).not.toBe(parent.getSessionId());
	const forkHost = await makeHost(settings);
	const forkNotifications: RecordedNotification[] = [];
	await startSession(forkHost, makeCtx(forkNotifications, { sessionManager: forked }));
	expect(invalidSettingsWarnings(forkNotifications)).toHaveLength(1);
});

test("C settings warning stays suppressed when the marker is off the active branch", async () => {
	const settings = { "pi-schematic": true };
	const sessionManager = SessionManager.inMemory(process.cwd());
	const anchorId = sessionManager.appendCustomEntry("pi-schematic-readonly", { enabled: true });
	const pi = await makeHost(settings);
	const notifications: RecordedNotification[] = [];
	await startSession(pi, makeCtx(notifications, { sessionManager }));
	expect(invalidSettingsWarnings(notifications)).toHaveLength(1);
	const [marker] = appendedData(pi, "pi-schematic-settings-warning");
	assertPresent(marker);
	sessionManager.appendCustomEntry("pi-schematic-settings-warning", marker);
	sessionManager.branch(anchorId);
	const reloaded = await makeHost(settings);
	const reloadedNotifications: RecordedNotification[] = [];
	await startSession(reloaded, makeCtx(reloadedNotifications, { sessionManager }));
	expect(invalidSettingsWarnings(reloadedNotifications)).toHaveLength(0);
});

test("C headless invalid settings record no marker, so interactive resume warns", async () => {
	const settings = { "pi-schematic": true };
	const sessionManager = SessionManager.inMemory(process.cwd());
	const pi = await makeHost(settings);
	const headless = createExtensionContext({
		modelRegistry: undefined,
		sessionManager,
		getContextUsage: () => undefined,
		isProjectTrusted: () => false,
	});
	// notify is unstubbed in this ctx: any warn attempt throws, proving the hasUI guard.
	await startSession(pi, headless);
	expect(appendedData(pi, "pi-schematic-settings-warning")).toStrictEqual([]);
	const interactive = await makeHost(settings);
	const notifications: RecordedNotification[] = [];
	await startSession(interactive, makeCtx(notifications, { sessionManager }));
	expect(invalidSettingsWarnings(notifications)).toHaveLength(1);
});

test("C invalid namespace falls back to defaults", async () => {
	const pi = await makeHost({ "pi-schematic": true });
	const notifications: RecordedNotification[] = [];
	const ctx = makeCtx(notifications);
	await startSession(pi, ctx);
	await getCommand(pi, "testtoggle-toggle").handler("", ctx);
	expect(notifications).toContainEqual({ message: "[testtoggle] disabled", level: "info" });
	expect(await writeBlocked(pi)).toBe(false);
});

test("C per-key invalid warns once and the valid key still applies", async () => {
	const pi = await makeHost({ "pi-schematic": { testtoggle: "yes", readonly: true } });
	const notifications: RecordedNotification[] = [];
	const ctx = makeCtx(notifications);
	await startSession(pi, ctx);
	expect(invalidSettingsWarnings(notifications)).toHaveLength(1);
	expect(invalidSettingsWarnings(notifications)[0]?.message).toContain("pi-schematic.testtoggle");
	expect(await writeBlocked(pi)).toBe(true);
	await getCommand(pi, "testtoggle-toggle").handler("", ctx);
	expect(notifications).toContainEqual({ message: "[testtoggle] disabled", level: "info" });
});

test("C shadowed invalid settings never warn", async () => {
	const sessionManager = SessionManager.inMemory(process.cwd());
	sessionManager.appendCustomEntry("pi-schematic-readonly", { enabled: true });
	sessionManager.appendCustomEntry("pi-schematic-testtoggle", { enabled: true });
	const pi = await makeHost({ "pi-schematic": true });
	const notifications: RecordedNotification[] = [];
	await startSession(pi, makeCtx(notifications, { sessionManager }));
	expect(invalidSettingsWarnings(notifications)).toHaveLength(0);
	expect(await writeBlocked(pi)).toBe(true);
});

test("C headless invalid settings fall back to defaults without notify", async () => {
	const pi = await makeHost({ "pi-schematic": true });
	const headless = createExtensionContext({
		modelRegistry: undefined,
		sessionManager: SessionManager.inMemory(process.cwd()),
		getContextUsage: () => undefined,
		isProjectTrusted: () => false,
	});
	// notify is unstubbed in this ctx: any warn attempt throws, proving the hasUI guard.
	await startSession(pi, headless);
	const messages = await contextMessages(pi, headless);
	expect(toggleNudgeTypes(messages)).toStrictEqual([]);
	expect(await writeBlocked(pi)).toBe(false);
});

test("C headless valid settings apply without notify", async () => {
	const pi = await makeHost({ "pi-schematic": { testtoggle: false } });
	const headless = createExtensionContext({
		modelRegistry: undefined,
		sessionManager: SessionManager.inMemory(process.cwd()),
		getContextUsage: () => undefined,
		isProjectTrusted: () => false,
	});
	await startSession(pi, headless);
	const messages = await contextMessages(pi, headless);
	expect(toggleNudgeTypes(messages)).toStrictEqual(["pi-schematic-testtoggle-nudge"]);
	expect(toggleNudges(messages)[0]?.content).toBe("TESTTOGGLE_NUDGE");
});

// ── D. Command/nudge lifecycle, test feature alone ─────────────────

test("D testtoggle command flips, persists and nudges exactly once", async () => {
	const pi = await createTestHost(testOnlyFactory);
	const notifications: RecordedNotification[] = [];
	const ctx = makeCtx(notifications);
	await startSession(pi, ctx);
	await getCommand(pi, "testtoggle-toggle").handler("", ctx);
	expect(appendedData(pi, "pi-schematic-testtoggle")).toStrictEqual([{ enabled: false }]);
	const first = await contextMessages(pi, { getContextUsage: () => undefined });
	expect(toggleNudgeTypes(first)).toStrictEqual(["pi-schematic-testtoggle-nudge"]);
	expect(toggleNudges(first)[0]?.content).toBe("TESTTOGGLE_NUDGE");
	const second = await contextMessages(pi, { getContextUsage: () => undefined });
	expect(toggleNudgeTypes(second)).toStrictEqual([]);
});

test("D headless testtoggle command is a no-op", async () => {
	const pi = await createTestHost(testOnlyFactory);
	await getCommand(pi, "testtoggle-toggle").handler("", createCommandContext({ getContextUsage: () => undefined }));
	expect(getHostRecords(pi).appendedEntries).toHaveLength(0);
	const ctx = makeCtx();
	await getCommand(pi, "testtoggle-toggle").handler("", ctx);
	expect(appendedData(pi, "pi-schematic-testtoggle")).toStrictEqual([{ enabled: true }]);
});

// ── E. Frontmatter ─────────────────────────────────────────────────

let isolatedAgentDir: string;
beforeAll(async () => {
	isolatedAgentDir = await tmpDir();
	return () => rm(isolatedAgentDir, { recursive: true, force: true });
});
beforeEach(() => {
	vi.stubEnv("PI_CODING_AGENT_DIR", isolatedAgentDir);
});

function frontmatterHandlers(pi: TestPI) {
	return {
		inputHandler: (event: Omit<InputEvent, "type">, ctx: ExtensionContext) => getOnlyHandler(pi, "input")({ type: "input", ...event }, ctx),
		beforeStartHandler: (event: ReturnType<typeof createBeforeAgentStartEvent>, ctx: ExtensionContext) => getOnlyHandler(pi, "before_agent_start")(event, ctx),
	};
}

function makePromptCommand(name: string, filePath: string) {
	return {
		name,
		source: "prompt" as const,
		description: "Test prompt",
		sourceInfo: { path: filePath, source: "test", scope: "temporary" as const, origin: "top-level" as const },
	};
}

async function writeTogglePrompt(dir: string, name: string, frontmatter: string): Promise<string> {
	const filePath = join(dir, `${name}.md`);
	await writeFile(filePath, `---\n${frontmatter}\ndescription: "Test"\n---\n\nBody content.\n`);
	return filePath;
}

function toggleEntries(pi: TestPI) {
	return getHostRecords(pi)
		.appendedEntries.filter((e) => e.customType === "pi-schematic-readonly" || e.customType === "pi-schematic-testtoggle")
		.map((e) => ({ customType: e.customType, data: e.data }));
}

function issueEntries(pi: TestPI) {
	return getHostRecords(pi).appendedEntries.filter((e) => e.customType === "pi-schematic-frontmatter-issue");
}

function issueOf(pi: TestPI): unknown {
	const [first] = issueEntries(pi);
	if (!isRecord(first.data)) {
		throw new Error("The frontmatter issue entry has no object data.");
	}
	return first.data.issue;
}

// One persisted issue entry plus one warning naming it: the one-report contract.
function expectIssueReport(pi: TestPI, notifications: readonly RecordedNotification[], issue: unknown, message: string): void {
	expect(issueEntries(pi)).toHaveLength(1);
	expect(issueOf(pi)).toStrictEqual(issue);
	expect(notifications).toContainEqual({ message, level: "warning" });
}

async function startedFrontmatterHost(
	factory: (pi: ExtensionAPI) => void = bothFactory,
): Promise<{ pi: TestPI; ctx: ReturnType<typeof makeCtx>; notifications: RecordedNotification[] }> {
	const pi = await makeHost(undefined, factory);
	const notifications: RecordedNotification[] = [];
	const ctx = makeCtx(notifications);
	await startSession(pi, ctx);
	notifications.length = 0;
	return { pi, ctx, notifications };
}

testWithDir("E both frontmatter toggles flip and nudge in registration order", async ({ dir }) => {
	const filePath = await writeTogglePrompt(dir, "both", "readonly: true\ntesttoggle: false");
	const { pi, ctx } = await startedFrontmatterHost();
	const { inputHandler, beforeStartHandler } = frontmatterHandlers(pi);
	pi.setCommands([makePromptCommand("both", filePath)]);
	await inputHandler({ text: "/both", source: "interactive" }, ctx);
	await beforeStartHandler(createBeforeAgentStartEvent({ skills: [] }), ctx);
	expect(toggleEntries(pi)).toStrictEqual([
		{ customType: "pi-schematic-readonly", data: { enabled: true } },
		{ customType: "pi-schematic-testtoggle", data: { enabled: false } },
	]);
	const first = await contextMessages(pi, { getContextUsage: () => undefined });
	expect(toggleNudgeTypes(first)).toStrictEqual(["pi-schematic-readonly-nudge", "pi-schematic-testtoggle-nudge"]);
	const second = await contextMessages(pi, { getContextUsage: () => undefined });
	expect(toggleNudgeTypes(second)).toStrictEqual([]);
});

testWithDir("E mixed invalid toggle reports once and the valid toggle applies", async ({ dir }) => {
	const filePath = await writeTogglePrompt(dir, "mixed", 'readonly: "yes"\ntesttoggle: false');
	const { pi, ctx } = await startedFrontmatterHost();
	const { inputHandler, beforeStartHandler } = frontmatterHandlers(pi);
	pi.setCommands([makePromptCommand("mixed", filePath)]);
	await inputHandler({ text: "/mixed", source: "interactive" }, ctx);
	await beforeStartHandler(createBeforeAgentStartEvent({ skills: [] }), ctx);
	expect(issueEntries(pi)).toHaveLength(1);
	expect(issueOf(pi)).toStrictEqual({ kind: "invalid-toggle-value", filePath, featureId: "readonly" });
	expect(toggleEntries(pi)).toStrictEqual([{ customType: "pi-schematic-testtoggle", data: { enabled: false } }]);
});

testWithDir("E streaming toggle frontmatter is handled without flipping", async ({ dir }) => {
	const filePath = await writeTogglePrompt(dir, "streaming", "readonly: true\ntesttoggle: false");
	const { pi, ctx } = await startedFrontmatterHost();
	const { inputHandler, beforeStartHandler } = frontmatterHandlers(pi);
	pi.setCommands([makePromptCommand("streaming", filePath)]);
	const result = await inputHandler({ text: "/streaming", source: "interactive", streamingBehavior: "steer" }, ctx);
	expect(result).toStrictEqual({ action: "handled" });
	await beforeStartHandler(createBeforeAgentStartEvent({ skills: [] }), ctx);
	expect(toggleEntries(pi)).toStrictEqual([]);
	expect(issueEntries(pi)).toHaveLength(0);
	expect(await writeBlocked(pi)).toBe(false);
});

testWithDir("E streaming invalid toggle reports the issue without queueing", async ({ dir }) => {
	const filePath = await writeTogglePrompt(dir, "streaming-bad", 'readonly: "yes"');
	const { pi, ctx, notifications } = await startedFrontmatterHost();
	const { inputHandler, beforeStartHandler } = frontmatterHandlers(pi);
	pi.setCommands([makePromptCommand("streaming-bad", filePath)]);
	const result = await inputHandler({ text: "/streaming-bad", source: "interactive", streamingBehavior: "steer" }, ctx);
	expect(result).toStrictEqual({ action: "continue" });
	expectIssueReport(
		pi,
		notifications,
		{ kind: "invalid-toggle-value", filePath, featureId: "readonly" },
		`Frontmatter ignored for \`/streaming-bad\`: \`readonly\` frontmatter must be \`true\` or \`false\` at \`${filePath}\`.`,
	);
	await beforeStartHandler(createBeforeAgentStartEvent({ skills: [] }), ctx);
	expect(issueEntries(pi)).toHaveLength(1);
	expect(toggleEntries(pi)).toStrictEqual([]);
});

testWithDir("E busy invalid toggle queues and reports once at the next drain", async ({ dir }) => {
	const filePath = await writeTogglePrompt(dir, "busy-bad", 'readonly: "yes"');
	const { pi, notifications } = await startedFrontmatterHost();
	const busyCtx = makeCtx(notifications, { isIdle: () => false });
	const { inputHandler, beforeStartHandler } = frontmatterHandlers(pi);
	pi.setCommands([makePromptCommand("busy-bad", filePath)]);
	const result = await inputHandler({ text: "/busy-bad", source: "interactive" }, busyCtx);
	expect(result).toStrictEqual({ action: "continue" });
	await beforeStartHandler(createBeforeAgentStartEvent({ skills: [] }), busyCtx);
	expectIssueReport(
		pi,
		notifications,
		{ kind: "invalid-toggle-value", filePath, featureId: "readonly" },
		`Frontmatter ignored for \`/busy-bad\`: \`readonly\` frontmatter must be \`true\` or \`false\` at \`${filePath}\`.`,
	);
	expect(issueEntries(pi)).toHaveLength(1);
	expect(toggleEntries(pi)).toStrictEqual([]);
});

testWithDir("E streaming invalid toggle with model selection handled without toggle issue", async ({ dir }) => {
	const filePath = await writeTogglePrompt(dir, "streaming-mixed", 'readonly: "yes"\nthinking: low');
	const { pi, ctx } = await startedFrontmatterHost();
	const { inputHandler, beforeStartHandler } = frontmatterHandlers(pi);
	pi.setCommands([makePromptCommand("streaming-mixed", filePath)]);
	const result = await inputHandler({ text: "/streaming-mixed", source: "interactive", streamingBehavior: "steer" }, ctx);
	expect(result).toStrictEqual({ action: "handled" });
	await beforeStartHandler(createBeforeAgentStartEvent({ skills: [] }), ctx);
	expect(issueEntries(pi)).toHaveLength(0);
	expect(toggleEntries(pi)).toStrictEqual([]);
});

testWithDir("E failed model preflight handled without toggle issue or queueing", async ({ dir }) => {
	const filePath = await writeTogglePrompt(dir, "bad-model", 'readonly: "yes"\nmodel: nope/missing');
	const { pi, notifications } = await startedFrontmatterHost();
	const modelCtx = makeCtx(notifications, {
		model: testModel({ provider: "openai", id: "gpt-current", input: [], reasoning: false }),
		modelRegistry: createModelRegistry({ find: () => undefined, hasConfiguredAuth: () => false }),
	});
	const { inputHandler, beforeStartHandler } = frontmatterHandlers(pi);
	pi.setCommands([makePromptCommand("bad-model", filePath)]);
	const result = await inputHandler({ text: "/bad-model", source: "interactive" }, modelCtx);
	expect(result).toStrictEqual({ action: "handled" });
	await beforeStartHandler(createBeforeAgentStartEvent({ skills: [] }), modelCtx);
	expect(issueEntries(pi)).toHaveLength(0);
	expect(toggleEntries(pi)).toStrictEqual([]);
});

testWithDir("E busy mixed invalid and valid toggles report once and the valid toggle applies at the next drain", async ({ dir }) => {
	const filePath = await writeTogglePrompt(dir, "busy-mixed", 'readonly: "yes"\ntesttoggle: false');
	const { pi, notifications } = await startedFrontmatterHost();
	const busyCtx = makeCtx(notifications, { isIdle: () => false });
	const { inputHandler, beforeStartHandler } = frontmatterHandlers(pi);
	pi.setCommands([makePromptCommand("busy-mixed", filePath)]);
	const result = await inputHandler({ text: "/busy-mixed", source: "interactive" }, busyCtx);
	expect(result).toStrictEqual({ action: "continue" });
	await beforeStartHandler(createBeforeAgentStartEvent({ skills: [] }), busyCtx);
	expectIssueReport(
		pi,
		notifications,
		{ kind: "invalid-toggle-value", filePath, featureId: "readonly" },
		`Frontmatter ignored for \`/busy-mixed\`: \`readonly\` frontmatter must be \`true\` or \`false\` at \`${filePath}\`.`,
	);
	expect(issueEntries(pi)).toHaveLength(1);
	expect(toggleEntries(pi)).toStrictEqual([{ customType: "pi-schematic-testtoggle", data: { enabled: false } }]);
});

testWithDir("E busy valid toggle with invalid thinking reports the non-toggle issue, applies no thinking, and queues the toggle", async ({ dir }) => {
	const filePath = await writeTogglePrompt(dir, "busy-thinking", "readonly: true\nthinking: bogus");
	const { pi, notifications } = await startedFrontmatterHost();
	const busyCtx = makeCtx(notifications, {
		isIdle: () => false,
		model: testModel({ provider: "openai", id: "gpt-current", input: [], reasoning: true }),
		modelRegistry: createModelRegistry({ find: () => undefined, hasConfiguredAuth: () => true }),
	});
	const { inputHandler, beforeStartHandler } = frontmatterHandlers(pi);
	pi.setCommands([makePromptCommand("busy-thinking", filePath)]);
	const result = await inputHandler({ text: "/busy-thinking", source: "interactive" }, busyCtx);
	expect(result).toStrictEqual({ action: "continue" });
	// Preflight owns the non-toggle issue and reports it at input time.
	expectIssueReport(
		pi,
		notifications,
		{ kind: "invalid-thinking-value", filePath },
		`Frontmatter ignored for \`/busy-thinking\`: \`thinking\` frontmatter must be one of: off, minimal, low, medium, high, xhigh, max at \`${filePath}\`.`,
	);
	await beforeStartHandler(createBeforeAgentStartEvent({ skills: [] }), busyCtx);
	const applied = [...toggleEntries(pi), ...getHostRecords(pi).appendedEntries.filter((e) => e.customType === "pi-schematic-thinking-change")];
	expect(applied).toStrictEqual([{ customType: "pi-schematic-readonly", data: { enabled: true } }]);
});

testWithDir("E streaming malformed frontmatter reports the issue without queueing", async ({ dir }) => {
	const filePath = await writeTogglePrompt(dir, "streaming-malformed", "readonly: [");
	const { pi, ctx, notifications } = await startedFrontmatterHost();
	const { inputHandler } = frontmatterHandlers(pi);
	pi.setCommands([makePromptCommand("streaming-malformed", filePath)]);
	const result = await inputHandler({ text: "/streaming-malformed", source: "interactive", streamingBehavior: "followUp" }, ctx);
	expect(result).toStrictEqual({ action: "continue" });
	expectIssueReport(
		pi,
		notifications,
		{ kind: "malformed-frontmatter", filePath },
		`Frontmatter ignored for \`/streaming-malformed\`: frontmatter could not be parsed at \`${filePath}\`.`,
	);
});

testWithDir("E aliased feature invalid warning names the frontmatter key, not the feature id", async ({ dir }) => {
	const filePath = await writeTogglePrompt(dir, "aliased-bad", 'alias-key: "yes"');
	const { pi, ctx, notifications } = await startedFrontmatterHost(aliasedFactory);
	const { inputHandler, beforeStartHandler } = frontmatterHandlers(pi);
	pi.setCommands([makePromptCommand("aliased-bad", filePath)]);
	await inputHandler({ text: "/aliased-bad", source: "interactive" }, ctx);
	await beforeStartHandler(createBeforeAgentStartEvent({ skills: [] }), ctx);
	expect(issueOf(pi)).toStrictEqual({ kind: "invalid-toggle-value", filePath, featureId: "aliased" });
	const warning = notifications.find((n) => n.level === "warning");
	expect(warning?.message).toContain("`alias-key` frontmatter must be `true` or `false`");
	expect(warning?.message).not.toContain("`aliased` frontmatter");
});

testWithDir("E idle input keeps late frontmatter resolution", async ({ dir }) => {
	const filePath = await writeTogglePrompt(dir, "late-idle", 'readonly: "yes"');
	const { pi, ctx } = await startedFrontmatterHost();
	const { inputHandler, beforeStartHandler } = frontmatterHandlers(pi);
	pi.setCommands([makePromptCommand("late-idle", filePath)]);
	const result = await inputHandler({ text: "/late-idle", source: "interactive" }, ctx);
	expect(result).toStrictEqual({ action: "continue" });
	await writeTogglePrompt(dir, "late-idle", "readonly: true");
	await bumpMtimeForCacheReread(filePath);
	await beforeStartHandler(createBeforeAgentStartEvent({ skills: [] }), ctx);
	expect(toggleEntries(pi)).toStrictEqual([{ customType: "pi-schematic-readonly", data: { enabled: true } }]);
	expect(await writeBlocked(pi)).toBe(true);
});

testWithDir("E unchanged frontmatter toggles append nothing and stay silent", async ({ dir }) => {
	const filePath = await writeTogglePrompt(dir, "unchanged", "readonly: false\ntesttoggle: true");
	const { pi, ctx, notifications } = await startedFrontmatterHost();
	const { inputHandler, beforeStartHandler } = frontmatterHandlers(pi);
	pi.setCommands([makePromptCommand("unchanged", filePath)]);
	await inputHandler({ text: "/unchanged", source: "interactive" }, ctx);
	await beforeStartHandler(createBeforeAgentStartEvent({ skills: [] }), ctx);
	expect(toggleEntries(pi)).toStrictEqual([]);
	expect(notifications).toHaveLength(0);
});

testWithDir("E unchanged first intent resolves its feature and the drain continues", async ({ dir }) => {
	const stillOffPath = await writeTogglePrompt(dir, "still-off", "readonly: false");
	const switchPath = await writeTogglePrompt(dir, "switch", "readonly: true\ntesttoggle: false");
	const { pi, ctx } = await startedFrontmatterHost();
	const { inputHandler, beforeStartHandler } = frontmatterHandlers(pi);
	pi.setCommands([makePromptCommand("still-off", stillOffPath), makePromptCommand("switch", switchPath)]);
	await inputHandler({ text: "/still-off", source: "interactive" }, ctx);
	await inputHandler({ text: "/switch", source: "interactive" }, ctx);
	await beforeStartHandler(createBeforeAgentStartEvent({ skills: [] }), ctx);
	// The unchanged readonly:false resolves readonly for this drain, so the later
	// readonly:true is discarded; the other feature still applies and nudges.
	expect(toggleEntries(pi)).toStrictEqual([{ customType: "pi-schematic-testtoggle", data: { enabled: false } }]);
	const first = await contextMessages(pi, { getContextUsage: () => undefined });
	expect(toggleNudgeTypes(first)).toStrictEqual(["pi-schematic-testtoggle-nudge"]);
	await beforeStartHandler(createBeforeAgentStartEvent({ skills: [] }), ctx);
	expect(toggleEntries(pi)).toStrictEqual([{ customType: "pi-schematic-testtoggle", data: { enabled: false } }]);
	const second = await contextMessages(pi, { getContextUsage: () => undefined });
	expect(toggleNudgeTypes(second)).toStrictEqual([]);
});

testWithDir("E queued bad file is discarded once and the good queued toggle applies", async ({ dir }) => {
	const badPath = await writeTogglePrompt(dir, "bad-toggle", 'readonly: "yes"');
	const goodPath = await writeTogglePrompt(dir, "good-toggle", "testtoggle: false");
	const { pi, ctx } = await startedFrontmatterHost();
	const { inputHandler, beforeStartHandler } = frontmatterHandlers(pi);
	pi.setCommands([makePromptCommand("bad-toggle", badPath), makePromptCommand("good-toggle", goodPath)]);
	await inputHandler({ text: "/bad-toggle", source: "interactive" }, ctx);
	// Same invalid file queued again in the same drain: reported once per drain.
	await inputHandler({ text: "/bad-toggle", source: "interactive" }, ctx);
	await inputHandler({ text: "/good-toggle", source: "interactive" }, ctx);
	await beforeStartHandler(createBeforeAgentStartEvent({ skills: [] }), ctx);
	expect(issueEntries(pi)).toHaveLength(1);
	expect(toggleEntries(pi)).toStrictEqual([{ customType: "pi-schematic-testtoggle", data: { enabled: false } }]);
	await beforeStartHandler(createBeforeAgentStartEvent({ skills: [] }), ctx);
	expect(issueEntries(pi)).toHaveLength(1);
});

// ── F. Lost-successor rearm for both features ──────────────────────

const ELIGIBLE_USAGE: ContextUsage = { tokens: 50_000, percent: 25, contextWindow: 200_000 };

function boundaryDrafts(results: unknown[]): Record<string, unknown>[] {
	for (const result of results) {
		if (isRecord(result) && Array.isArray(result.entries)) {
			return result.entries.filter(isRecord);
		}
	}
	throw new Error("turn_end returned no boundary entries.");
}

test("F lost successor spends then rearms nudges for both features", async () => {
	const sessionManager = SessionManager.inMemory(process.cwd());
	const pi = await makeHost({ "pi-schematic": { readonly: true, testtoggle: false } });
	const notifications: RecordedNotification[] = [];
	const abort = vi.fn();
	const ctx = createToolContext(ctxBase(notifications, { sessionManager, usage: ELIGIBLE_USAGE, abort }));
	await startSession(pi, ctx);
	// Spend the rehydration nudges so the lost-successor arm is the only pending source.
	await contextMessages(pi, ctx);

	await getTool(pi, "handoff").execute("call-1", { nextInstruction: "finish the report", context: "mid-task" }, undefined, undefined, ctx);
	const drafts = boundaryDrafts(await callHandlers(pi, "turn_end", turnEndEvent({ toolResults: [handoffToolResult("call-1")] }), ctx));
	const cut = drafts.find((draft) => draft.type === "compaction");
	assertPresent(cut, "the boundary drafts carry the cut");
	assertString(cut.summary);
	const details = recordOf(cut.details, "the cut draft details");
	assertString(details.handoffId);
	// Persist the cut without its successor: the lost-successor shape.
	sessionManager.appendCompaction(cut.summary, null, 0, { handoff: true, handoffId: details.handoffId });

	await emitAll(pi, "turn_start", { type: "turn_start", turnIndex: 1, timestamp: 0 }, ctx);
	expect(abort).toHaveBeenCalledTimes(1);
	const failure = getHostRecords(pi).sentMessages.find((m) => m.message.customType === "pi-schematic-handoff-failed");
	expect(failure?.message.content).toContain(REASON_SUCCESSOR_NOT_PERSISTED);

	const abortedTurn = await contextMessages(pi, ctx);
	expect(toggleNudgeTypes(abortedTurn)).toStrictEqual(["pi-schematic-readonly-nudge", "pi-schematic-testtoggle-nudge"]);

	await emitAll(pi, "agent_settled", { type: "agent_settled", aborted: true }, ctx);
	const rearmed = await contextMessages(pi, ctx);
	expect(toggleNudgeTypes(rearmed)).toStrictEqual(["pi-schematic-readonly-nudge", "pi-schematic-testtoggle-nudge"]);
	const following = await contextMessages(pi, ctx);
	expect(toggleNudgeTypes(following)).toStrictEqual([]);
});

test("F successful successor nudges the inverse feature exactly once", async () => {
	const pi = await makeHost({ "pi-schematic": { readonly: false, testtoggle: false } });
	const notifications: RecordedNotification[] = [];
	const ctx = createToolContext(ctxBase(notifications, { usage: ELIGIBLE_USAGE }));
	await startSession(pi, ctx);
	// Spend the rehydration nudge so only handoff completion can arm the next one.
	await contextMessages(pi, ctx);

	await getTool(pi, "handoff").execute("call-1", { nextInstruction: "finish the report", context: "mid-task" }, undefined, undefined, ctx);
	const drafts = boundaryDrafts(await callHandlers(pi, "turn_end", turnEndEvent({ toolResults: [handoffToolResult("call-1")] }), ctx));
	const branch = drafts.map((draft, index) => ({
		...draft,
		id: `entry-${index}`,
		parentId: index === 0 ? null : `entry-${index - 1}`,
		timestamp: "2026-01-01T00:00:00.000Z",
	}));
	await emitAll(
		pi,
		"turn_start",
		{ type: "turn_start", turnIndex: 1, timestamp: 0 },
		{
			hasUI: false,
			getContextUsage: () => null,
			sessionManager: { getBranch: () => branch },
		},
	);

	const successor = await contextMessages(pi, ctx);
	expect(toggleNudgeTypes(successor)).toStrictEqual(["pi-schematic-testtoggle-nudge"]);
	const following = await contextMessages(pi, ctx);
	expect(toggleNudgeTypes(following)).toStrictEqual([]);
});

test("F lost successor preserves a pre-queued manual nudge in a no-rehydrate state", async () => {
	const sessionManager = SessionManager.inMemory(process.cwd());
	const pi = await makeHost({ "pi-schematic": { readonly: false, testtoggle: false } });
	const notifications: RecordedNotification[] = [];
	const abort = vi.fn();
	const ctx = createToolContext(ctxBase(notifications, { sessionManager, usage: ELIGIBLE_USAGE, abort }));
	await startSession(pi, ctx);
	// Spend the rehydration nudge; the manual toggle below then puts testtoggle in
	// its no-rehydrate state (enabled) while arming its nudge as pending.
	await contextMessages(pi, ctx);
	await getCommand(pi, "testtoggle-toggle").handler("", makeCtx(notifications));

	await getTool(pi, "handoff").execute("call-1", { nextInstruction: "finish the report", context: "mid-task" }, undefined, undefined, ctx);
	const drafts = boundaryDrafts(await callHandlers(pi, "turn_end", turnEndEvent({ toolResults: [handoffToolResult("call-1")] }), ctx));
	const cut = drafts.find((draft) => draft.type === "compaction");
	assertPresent(cut, "the boundary drafts carry the cut");
	assertString(cut.summary);
	const details = recordOf(cut.details, "the cut draft details");
	assertString(details.handoffId);
	sessionManager.appendCompaction(cut.summary, null, 0, { handoff: true, handoffId: details.handoffId });

	await emitAll(pi, "turn_start", { type: "turn_start", turnIndex: 1, timestamp: 0 }, ctx);
	expect(abort).toHaveBeenCalledTimes(1);
	const abortedTurn = await contextMessages(pi, ctx);
	expect(toggleNudgeTypes(abortedTurn)).toStrictEqual(["pi-schematic-testtoggle-nudge"]);

	await emitAll(pi, "agent_settled", { type: "agent_settled", aborted: true }, ctx);
	const rearmed = await contextMessages(pi, ctx);
	expect(toggleNudgeTypes(rearmed)).toStrictEqual(["pi-schematic-testtoggle-nudge"]);
	const following = await contextMessages(pi, ctx);
	expect(toggleNudgeTypes(following)).toStrictEqual([]);
});

test("G session_start new resets both toggles to defaults and clears toggle statuses", async () => {
	const pi = await makeHost();
	const notifications: RecordedNotification[] = [];
	const setStatus = vi.fn();
	const ui = { ...recordingUI(notifications), setStatus };
	const ctx = createCommandContext({ ...ctxBase(notifications), ui });
	await startSession(pi, ctx);
	await getCommand(pi, "readonly").handler("", ctx);
	await getCommand(pi, "testtoggle-toggle").handler("", ctx);
	await contextMessages(pi, { getContextUsage: () => undefined });
	setStatus.mockClear();
	await emitAll(pi, "session_start", { type: "session_start", reason: "new" }, ctx);
	expect(await writeBlocked(pi)).toBe(false);
	expect(setStatus).toHaveBeenCalledWith(toggleStatusKey("testtoggle"), undefined);
	const messages = await contextMessages(pi, { getContextUsage: () => undefined });
	expect(toggleNudgeTypes(messages)).toStrictEqual([]);
	await getCommand(pi, "testtoggle-toggle").handler("", ctx);
	expect(notifications).toContainEqual({ message: "[testtoggle] disabled", level: "info" });
});
