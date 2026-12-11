import { afterEach, expect, test, vi } from "vitest";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createState } from "../../state.js";
import { startSpawnMonitor, type SpawnMonitor } from "../../spawn/monitor.js";
import { renderSpawnResult, flushSpawnFrameScheduler, NestedAgentSessionComponent, spawnProgressTicker } from "../../spawn/renderer.js";
import { assertInstanceOf } from "../assertions.js";
import { createSession, createToolRenderContext, stripAnsi, theme } from "./helpers.js";

afterEach(() => {
	vi.useRealTimers();
});

function listenerSession() {
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const session = Object.assign(createSession([]), {
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		abort: vi.fn(() => Promise.resolve()),
	});
	return {
		session,
		emit: (event: AgentSessionEvent) => {
			for (const listener of [...listeners]) {
				listener(event);
			}
		},
	};
}

function liveChild(id: string) {
	const child = listenerSession();
	const monitor: SpawnMonitor = startSpawnMonitor({
		session: child.session,
		model: "m",
		staleMs: 300000,
		isCurrent: () => true,
		publish: () => undefined,
		onDispose: () => undefined,
	});
	const state = createState();
	state.childSessions.set(id, child.session);
	state.liveChildSessions.set(id, child.session);
	state.childProgress.set(id, monitor);
	return { ...child, state, monitor };
}

test("live view follows the monitor: deltas every second for 301s never show quiet", () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "performance"] });
	const id = "tool-call-1";
	const { state, emit, monitor } = liveChild(id);
	const rendered = renderSpawnResult(
		{ content: [], details: { model: "m", thinking: "off", truncated: false, outcome: "running", progress: { ...monitor.snapshot(), staleMs: 300000 } } },
		false,
		theme,
		createToolRenderContext({ toolCallId: id }),
		state,
	);
	assertInstanceOf(rendered, NestedAgentSessionComponent);
	const component = rendered;
	emit({ type: "agent_start" });
	let last = "";
	for (let second = 1; second <= 301; second++) {
		vi.advanceTimersByTime(1000);
		const message = fauxAssistantMessage(`delta ${second}`);
		emit({ type: "message_update", message, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "d", partial: message } });
		flushSpawnFrameScheduler();
		last = stripAnsi(component.render(120).join("\n"));
		expect(last).not.toContain("quiet");
	}
	expect(last).toContain("● thinking · active 0s ago");
	expect(monitor.snapshot().warning).toBe(false);
	// Dispose so the shared ticker is released for other tests.
	component.dispose();
	expect(spawnProgressTicker.size()).toBe(0);
	monitor.dispose();
});
