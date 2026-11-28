// The deterministic pi adapter of the pi-events/v1 conformance runner. It drives the real
// extension through the unit test host (pi's real loader-built ExtensionAPI) with an in-process
// recording bus as `pi.events`, translates fixture actions into real tool calls, commands and
// lifecycle events, and reports raw events and host observations. It never decides pass or fail
// and never manufactures events: every recorded event came through `pi.events.emit`.
//
// Actions live in tests/conformance/actions/; a family adds a module there and lists it in
// actions/index.ts.

import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { __setPublicEventHooksForTests } from "../../events.js";
import { createCommandContext, createUIContext, theme } from "../unit/helpers.js";
import { createTestHost, getHostRecords } from "../unit/test-host.js";
import { ACTIONS } from "./actions/index.js";
import { createRecordingBus } from "./bus.js";
import { snapshot } from "./payload-probes.js";
import { loadContract } from "./oracle.js";
import type { Adapter, Given, Json, ObserverMode, Step, Trace } from "./protocol.js";
import type { PiWorld } from "./world.js";

const PI_DETERMINISTIC_CAPABILITIES = [
	"deterministic-core",
	"deterministic-clock",
	"deterministic-ids",
	"in-process-evidence",
	"observer-behaviors",
	"fault-transport-throws",
	"runtime-invalidation",
	"branch-persistence",
] as const;

class PiDeterministicAdapter implements Adapter {
	readonly capabilities: readonly string[] = [...PI_DETERMINISTIC_CAPABILITIES];
	readonly actions: readonly string[] = Object.keys(ACTIONS);
	private world: PiWorld | undefined;
	private readonly notifications: { message: string; type: string | undefined }[] = [];
	private readonly statuses = new Map<string, string | undefined>();
	private readonly widgets = new Map<string, Json>();
	private readonly observations: Record<string, Json> = {};
	private readonly cleanups: (() => void)[] = [];

	async open(given: Given, mode: ObserverMode): Promise<void> {
		const channels = Object.keys(loadContract().manifest.channels);
		const bus = createRecordingBus(mode, channels);
		let elapsed = 0;
		let ids = 0;
		const clock = given.clock;
		__setPublicEventHooksForTests({
			...(clock === undefined
				? {}
				: {
						epochNow: () => clock.epochMs + Math.round(elapsed),
						monotonicNow: () => clock.monotonicMs + elapsed,
					}),
			...(given.idPrefix === undefined ? {} : { newId: () => `${given.idPrefix ?? ""}${String(++ids)}` }),
		});
		const newSession = (id: string | undefined): SessionManager => {
			const manager = SessionManager.inMemory(process.cwd(), id === undefined ? undefined : { id });
			if (given.sessionUnavailable === true) {
				Object.assign(manager, { getSessionId: () => "" });
			}
			return manager;
		};
		let sessionManager = newSession(given.sessionId);
		let replacements = 0;
		// pi persists `pi.appendEntry` as a custom entry on the current branch; so does this host.
		const pi = await createTestHost(undefined, {
			eventBus: bus.bus,
			activeTools: ["read", "bash", "edit", "write"],
			onAppendEntry: (customType, data) => {
				sessionManager.appendCustomEntry(customType, data);
			},
		});
		const ui = createUIContext({
			notify: (message, type) => {
				this.notifications.push({ message, type });
			},
			setStatus: (key, text) => {
				this.statuses.set(key, text);
			},
			setWidget: (key: string, content: unknown) => {
				this.widgets.set(key, snapshot(content));
			},
			addAutocompleteProvider: () => {
				/* The conformance host offers no editor. */
			},
			custom: (factory, options) =>
				this.world?.customUi === undefined
					? Promise.reject(new Error("ctx.ui.custom is not available in the conformance host"))
					: this.world.customUi(factory, options),
		});
		const usage = given.contextUsage;
		const world: PiWorld = {
			pi,
			given,
			get sessionManager() {
				return sessionManager;
			},
			replaceSession: () => {
				sessionManager = newSession(given.newSessionIds?.[replacements++]);
			},
			aborts: 0,
			bus,
			hasUI: given.hasUI !== false,
			hostModel: undefined,
			hostModelRegistry: undefined,
			cwd: process.cwd(),
			projectTrusted: false,
			customUi: undefined,
			onClose: (cleanup) => {
				this.cleanups.push(cleanup);
			},
			contextUsage:
				usage === undefined || usage === null || typeof usage !== "object" || Array.isArray(usage)
					? null
					: {
							tokens: typeof usage.tokens === "number" ? usage.tokens : null,
							percent: typeof usage.percent === "number" ? usage.percent : null,
							contextWindow: typeof usage.contextWindow === "number" ? usage.contextWindow : 0,
						},
			ctx: () =>
				Object.assign(
					createCommandContext({
						cwd: world.cwd,
						hasUI: world.hasUI,
						mode: world.hasUI ? "tui" : "print",
						ui: { ...ui, theme },
						sessionManager: world.sessionManager,
						model: world.hostModel,
						modelRegistry: world.hostModelRegistry,
						isIdle: () => true,
						isProjectTrusted: () => world.projectTrusted,
						hasPendingMessages: () => false,
						abort: () => {
							world.aborts += 1;
						},
						getContextUsage: () => (world.contextUsage === null ? undefined : { ...world.contextUsage }),
					}),
					{ tools: [], executeTool: () => Promise.reject(new Error("executeTool is not available in the conformance host")) },
				),
			record: (name, value) => {
				this.observations[name] = snapshot(value);
			},
			advanceClock: (ms) => {
				elapsed += ms;
			},
		};
		this.world = world;
	}

	async act(step: Step): Promise<void> {
		const world = this.requireWorld();
		const handler = Object.hasOwn(ACTIONS, step.act) ? ACTIONS[step.act] : undefined;
		if (handler === undefined) {
			throw new Error(`The pi deterministic adapter has no action ${step.act}`);
		}
		try {
			await handler(world, step);
		} finally {
			world.bus.endStep();
		}
	}

	async observe(): Promise<Trace> {
		const world = this.requireWorld();
		const records = getHostRecords(world.pi);
		const evidence = world.bus.evidence();
		await world.bus.releaseGates();
		return {
			events: [...world.bus.events],
			evidence,
			observations: {
				...this.observations,
				"host.appendedEntries": snapshot(records.appendedEntries),
				"host.sentMessages": snapshot(records.sentMessages),
				"host.sentUserMessages": snapshot(records.sentUserMessages),
				"host.notifications": snapshot(this.notifications),
				"host.statuses": snapshot(Object.fromEntries(this.statuses)),
				"host.widgets": snapshot(Object.fromEntries(this.widgets)),
				"host.activeTools": snapshot(world.pi.activeTools),
				"host.branch": snapshot(world.sessionManager.getBranch().map(branchEntryView)),
				"host.aborts": world.aborts,
			},
		};
	}

	async close(): Promise<void> {
		const world = this.world;
		this.world = undefined;
		__setPublicEventHooksForTests(null);
		for (const cleanup of this.cleanups.splice(0).reverse()) {
			cleanup();
		}
		if (world !== undefined) {
			await world.bus.releaseGates();
			world.bus.dispose();
		}
	}

	private requireWorld(): PiWorld {
		if (this.world === undefined) {
			throw new Error("The adapter is not open.");
		}
		return this.world;
	}
}

/** A content-free view of one persisted branch entry: its type, custom type and details (handoff joins). */
function branchEntryView(entry: SessionEntry): Record<string, unknown> {
	const customType = entry.type === "custom" || entry.type === "custom_message" ? entry.customType : undefined;
	const details: unknown = entry.type === "compaction" || entry.type === "custom_message" ? entry.details : undefined;
	return { type: entry.type, ...(customType === undefined ? {} : { customType }), ...(details === undefined ? {} : { details }) };
}

export function createPiDeterministicAdapter(): Adapter {
	return new PiDeterministicAdapter();
}
