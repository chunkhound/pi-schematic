import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createExtensionRuntime, type AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { startSpawnMonitor } from "../../spawn/monitor.js";
import { registerSpawnProgress } from "../../spawn/status.js";
import { executeSpawn } from "../../spawn/index.js";
import { abortChildSession, createState, resetState } from "../../state.js";
import { renderSpawnResult, NestedAgentSessionComponent } from "../../spawn/renderer.js";
import { createDeferred, createSession, createToolContext, createToolRenderContext, createUIContext, theme } from "./helpers.js";
import { createTestHost, getHandlers } from "./test-host.js";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { assertInstanceOf } from "../assertions.js";
import type { SpawnResultDetails } from "../../spawn/shared.js";

function observableChild() {
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const abort = vi.fn(() => Promise.resolve());
	const session = Object.assign(createSession([{ role: "assistant", content: [{ type: "text", text: "answer" }] }]), {
		abort,
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	});
	return {
		session,
		abort,
		listeners,
		emit: (event: AgentSessionEvent) => {
			for (const listener of listeners) {
				listener(event);
			}
		},
	};
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
});
afterEach(() => {
	vi.useRealTimers();
});

function monitorFixture(staleMs = 300000) {
	const child = observableChild();
	const publish = vi.fn();
	const onDispose = vi.fn();
	const monitor = startSpawnMonitor({ session: child.session, model: "m", staleMs, isCurrent: () => true, publish, onDispose });
	return { ...child, monitor, publish, onDispose };
}

test("silence warns once, observed activity recovers once, and later silence warns again", () => {
	const f = monitorFixture();
	vi.advanceTimersByTime(300000);
	expect(f.publish).toHaveBeenLastCalledWith(expect.objectContaining({ warning: true, quietMs: 300000 }), "warning");
	vi.advanceTimersByTime(300000);
	expect(f.publish).toHaveBeenCalledTimes(1);
	f.emit({ type: "agent_start" });
	expect(f.publish).toHaveBeenLastCalledWith(expect.objectContaining({ warning: false, phase: "model" }), "resumed");
	f.emit({ type: "agent_start" });
	expect(f.publish).toHaveBeenCalledTimes(2);
	vi.advanceTimersByTime(300000);
	expect(f.publish).toHaveBeenLastCalledWith(expect.objectContaining({ warning: true }), "warning");
	f.monitor.dispose();
});

test("message deltas refresh snapshots without per-token publication", () => {
	const f = monitorFixture();
	f.emit({ type: "agent_start" });
	const before = f.publish.mock.calls.length;
	for (let n = 0; n < 20; n++) {
		vi.advanceTimersByTime(1000);
		const message = fauxAssistantMessage("delta");
		f.emit({ type: "message_update", message, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "delta", partial: message } });
	}
	expect(f.monitor.snapshot()).toMatchObject({ elapsedMs: 20000, quietMs: 0, phase: "model" });
	expect(f.publish).toHaveBeenCalledTimes(before);
	f.monitor.dispose();
});

test("disabled and huge thresholds do not create overflowing warning timers", () => {
	const disabled = monitorFixture(0);
	expect(vi.getTimerCount()).toBe(0);
	disabled.emit({ type: "agent_start" });
	expect(disabled.monitor.snapshot().phase).toBe("model");
	disabled.monitor.dispose();
	const huge = monitorFixture(Number.MAX_SAFE_INTEGER);
	vi.advanceTimersByTime(2147483647);
	expect(huge.publish).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(1);
	huge.monitor.dispose();
	expect(vi.getTimerCount()).toBe(0);
});

test("retry backoff grants grace without requiring a retry-end event", () => {
	const f = monitorFixture(1000);
	f.emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "private" });
	vi.advanceTimersByTime(2999);
	expect(f.monitor.snapshot().warning).toBe(false);
	vi.advanceTimersByTime(1);
	expect(f.publish).toHaveBeenLastCalledWith(expect.objectContaining({ warning: true }), "warning");
	f.monitor.dispose();
});

test("throwing observers and disposal callbacks are contained, disposal is idempotent", () => {
	const child = observableChild();
	const onDispose = vi.fn(() => {
		throw new Error("observer");
	});
	const monitor = startSpawnMonitor({
		session: child.session,
		model: "m",
		staleMs: 1000,
		isCurrent: () => true,
		publish: () => {
			throw new Error("observer");
		},
		onDispose,
	});
	expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
	expect(() => {
		child.emit({ type: "agent_start" });
	}).not.toThrow();
	expect(() => {
		monitor.dispose();
	}).not.toThrow();
	monitor.dispose();
	expect(onDispose).toHaveBeenCalledOnce();
	expect({ listeners: child.listeners.size, timers: vi.getTimerCount() }).toEqual({ listeners: 0, timers: 0 });
});

test("lost ownership stops observation and never publishes again", () => {
	const child = observableChild();
	let current = true;
	const publish = vi.fn();
	const monitor = startSpawnMonitor({ session: child.session, model: "m", staleMs: 1000, isCurrent: () => current, publish, onDispose: vi.fn() });
	current = false;
	vi.advanceTimersByTime(1000);
	expect(publish).not.toHaveBeenCalled();
	expect(child.listeners.size).toBe(0);
	expect(vi.getTimerCount()).toBe(0);
	monitor.dispose();
});

async function runningChild(
	options: { stale?: string; update?: (value: unknown) => void; uiThrows?: boolean; resetOnUpdate?: boolean; mode?: "tui" | "print" } = {},
) {
	const child = observableChild();
	const pending = createDeferred();
	const state = createState();
	const subscribedAtPrompt = vi.fn();
	Object.assign(child.session, {
		prompt: () => {
			subscribedAtPrompt(child.listeners.size);
			return pending.promise;
		},
		dispose: vi.fn(),
	});
	const pi = await createTestHost((api) => {
		registerSpawnProgress(api, state);
	});
	vi.spyOn(pi, "getFlag").mockReturnValue(options.stale);
	const updates = vi.fn((value: { content: unknown[]; details?: SpawnResultDetails }) => {
		options.update?.(value);
		if (options.resetOnUpdate === true) {
			resetState(state);
		}
	});
	const notify = vi.fn(() => {
		if (options.uiThrows === true) {
			throw new Error("UI");
		}
	});
	const setStatus = vi.fn(() => {
		if (options.uiThrows === true) {
			throw new Error("UI");
		}
	});
	const setWidget = vi.fn();
	const ctx = createToolContext({ hasUI: true, ...(options.mode ? { mode: options.mode } : {}), ui: createUIContext({ notify, setStatus, setWidget }) });
	// The helper context has no default model.
	ctx.model = {
		id: "m",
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
	const factory = vi.fn(() => Promise.resolve({ session: child.session, extensionsResult: { extensions: [], errors: [], runtime: createExtensionRuntime() } }));
	const controller = new AbortController();
	const result = executeSpawn("child", pi, ctx, state, { prompt: "private prompt" }, controller.signal, updates, "off", factory);
	await Promise.resolve();
	return { ...child, state, pi, ctx, pending, result, factory, updates, controller, subscribedAtPrompt, notify, setStatus, setWidget };
}

function expectClean(f: Awaited<ReturnType<typeof runningChild>>) {
	expect({ listeners: f.listeners.size, monitors: f.state.childProgress.size, timers: vi.getTimerCount() }).toEqual({ listeners: 0, monitors: 0, timers: 0 });
}

function checkWarningUpdate(f: Awaited<ReturnType<typeof runningChild>>) {
	const update = f.updates.mock.calls.at(-1)?.[0];
	expect(update?.content).toEqual([{ type: "text", text: expect.stringMatching(/no activity observed/i) as unknown }]);
	expect(update?.details).toMatchObject({ model: "m", thinking: "off", outcome: "running", progress: { warning: true } });
	expect(f.abort).not.toHaveBeenCalled();
}

test("runtime subscribes before prompt, exposes textual warnings and recovery, preserves the final answer", async () => {
	const f = await runningChild();
	expect(f.subscribedAtPrompt).toHaveBeenCalledWith(1);
	expect(f.state.childProgress.size).toBe(1);
	expect({ widgets: f.setWidget.mock.calls, notifications: f.notify.mock.calls }).toEqual({ widgets: [], notifications: [] });
	vi.advanceTimersByTime(300000);
	checkWarningUpdate(f);
	expect({ widgets: f.setWidget.mock.calls, notifications: f.notify.mock.calls }).toMatchObject({
		widgets: [],
		notifications: [[expect.any(String), "warning"]],
	});
	f.emit({ type: "agent_start" });
	f.pending.resolve();
	expect(await f.result).toMatchObject({ content: [{ type: "text", text: "answer" }], details: { outcome: "success" }, usage: { totalTokens: 0 } });
	expectClean(f);
});

test("TUI quiet warning shows once, clears on resume and on child completion", async () => {
	const f = await runningChild({ mode: "tui", stale: "1000" });
	vi.advanceTimersByTime(1000);
	expect({ widget: f.setWidget.mock.calls.at(-1), notifications: f.notify.mock.calls.length }).toEqual({
		widget: ["schematic-spawn-quiet", [expect.stringContaining("children quiet")]],
		notifications: 1,
	});
	vi.advanceTimersByTime(1000);
	expect(f.notify).toHaveBeenCalledTimes(1);
	f.emit({ type: "agent_start" });
	expect({ widget: f.setWidget.mock.calls.at(-1), notifications: f.notify.mock.calls.length }).toEqual({
		widget: ["schematic-spawn-quiet", undefined],
		notifications: 2,
	});
	vi.advanceTimersByTime(1000);
	expect(f.notify).toHaveBeenCalledTimes(3);
	f.emit({ type: "agent_start" });
	f.pending.resolve();
	await f.result;
	expect(f.setWidget).toHaveBeenLastCalledWith("schematic-spawn-quiet", undefined);
});

test("session shutdown disposes a quiet TUI child, clears its widget and timers", async () => {
	const f = await runningChild({ mode: "tui", stale: "1000" });
	vi.advanceTimersByTime(1000);
	expect(f.setWidget).toHaveBeenLastCalledWith("schematic-spawn-quiet", [expect.stringContaining("children quiet")]);
	await stopChild(f, "shutdown");
	expect(f.setWidget).toHaveBeenLastCalledWith("schematic-spawn-quiet", undefined);
	expect(f.state.childProgress.size).toBe(0);
	expect(vi.getTimerCount()).toBe(0);
	f.pending.resolve();
	await f.result;
	expect(f.listeners.size).toBe(0);
});

test("TUI disabled warning threshold never touches widget", async () => {
	const f = await runningChild({ mode: "tui", stale: "0" });
	vi.advanceTimersByTime(10000);
	f.pending.resolve();
	await f.result;
	expect(f.setWidget).not.toHaveBeenCalled();
});

test("synchronous reset in the initial update disposes monitoring and suppresses prompt", async () => {
	const f = await runningChild({ resetOnUpdate: true });
	await f.result;
	expect(f.subscribedAtPrompt).not.toHaveBeenCalled();
	expect(f.state.childProgress.size).toBe(0);
	expect(f.listeners.size).toBe(0);
	expect(vi.getTimerCount()).toBe(0);
});

test("invalid flag rejects before child creation", async () => {
	const f = await runningChild({ stale: "-1" });
	await expect(f.result).rejects.toThrow("spawn-stale-ms");
	expect(f.factory).not.toHaveBeenCalled();
});

test("throwing warning update and UI never fail the child", async () => {
	let count = 0;
	const f = await runningChild({
		uiThrows: true,
		update: () => {
			if (++count > 1) {
				throw new Error("observer");
			}
		},
	});
	vi.advanceTimersByTime(300000);
	f.emit({ type: "agent_start" });
	f.pending.resolve();
	expect(await f.result).toMatchObject({ details: { outcome: "success" } });
	expect(vi.getTimerCount()).toBe(0);
});

async function stopChild(f: Awaited<ReturnType<typeof runningChild>>, mode: string) {
	if (mode === "signal") {
		f.controller.abort();
	}
	if (mode === "shared abort") {
		await abortChildSession(f.state, f.session);
	}
	if (mode === "reset") {
		resetState(f.state);
	}
	if (mode === "shutdown") {
		for (const handler of getHandlers(f.pi, "session_shutdown")) {
			await handler({ type: "session_shutdown", reason: "quit" }, f.ctx);
		}
	}
	if (mode === "replacement") {
		for (const handler of getHandlers(f.pi, "session_start")) {
			await handler({ type: "session_start", reason: "resume" }, f.ctx);
		}
	}
}

test.each(["signal", "shared abort", "reset", "shutdown", "replacement"])("%s stops monitoring while the prompt is still unsettled", async (mode) => {
	const f = await runningChild();
	await stopChild(f, mode);
	const count = f.updates.mock.calls.length;
	expect(f.listeners.size).toBe(0);
	expect(f.state.childProgress.size).toBe(0);
	expect(vi.getTimerCount()).toBe(0);
	vi.advanceTimersByTime(600000);
	f.emit({ type: "agent_start" });
	expect(f.updates).toHaveBeenCalledTimes(count);
	expect(f.abort.mock.calls.length).toBe(Number(!["shutdown", "replacement"].includes(mode)));
	f.pending.resolve();
	await f.result;
});

test("warning observer can synchronously abort without rescheduling or leaving a status", async () => {
	let abort: (() => void) | undefined;
	const f = await runningChild({ update: () => abort?.() });
	abort = () => {
		f.controller.abort();
	};
	vi.advanceTimersByTime(300000);
	expect(f.state.childProgress.size).toBe(0);
	expect(f.listeners.size).toBe(0);
	expect(vi.getTimerCount()).toBe(0);
	expect(f.setStatus).toHaveBeenLastCalledWith("schematic-spawn-child", undefined);
	f.pending.resolve();
	await f.result;
});

test("renderer disposal stops observation before prompt settlement", async () => {
	const f = await runningChild();
	const component = renderSpawnResult(
		{ content: [], details: { model: "m", thinking: "off", truncated: false, outcome: "running" } },
		false,
		theme,
		createToolRenderContext({ toolCallId: "child" }),
		f.state,
	);
	expect(component).toBeInstanceOf(NestedAgentSessionComponent);
	assertInstanceOf(component, NestedAgentSessionComponent);
	component.dispose();
	expect(f.state.childProgress.size).toBe(0);
	expect(f.listeners.size).toBe(0);
	expect(vi.getTimerCount()).toBe(0);
	f.pending.resolve();
	await f.result;
});

test("old completion cannot remove a replacement monitor at the same id", async () => {
	const f = await runningChild();
	const old = f.state.childProgress.get("child");
	const replacement = monitorFixture();
	f.state.childProgress.set("child", replacement.monitor);
	old?.dispose();
	expect(f.state.childProgress.get("child")).toBe(replacement.monitor);
	f.pending.resolve();
	await f.result;
	expect(f.state.childProgress.get("child")).toBe(replacement.monitor);
	replacement.monitor.dispose();
});
