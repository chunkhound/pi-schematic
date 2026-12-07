// The in-process event bus the deterministic adapter installs as `pi.events`: pi's own bus
// (`createEventBus`, so listener wrapping, ordering and error isolation stay pi's) behind a
// transport recorder that captures every emission, plus the observer behaviors of
// adapter-protocol.md attached as ordinary listeners. The recorder captures raw evidence only; it
// never decides pass or fail.

import { createEventBus, type EventBus } from "@earendil-works/pi-coding-agent";
import { attemptMutation, containersOf, snapshot, unfrozenPaths } from "./payload-probes.js";
import type { EmissionEvidence, EventRecord, ObserverMode } from "./protocol.js";

interface PendingEvidence extends EmissionEvidence {
	gatedSettled: number;
	retained: Map<number, unknown>;
}

/** Channels the observers subscribe to: the contract's eleven, read from its manifest by the caller. */
export interface RecordingBus {
	bus: EventBus;
	events: EventRecord[];
	evidence(): EmissionEvidence[];
	/** Mark the end of a step: async-gated observers still pending for events of this step are counted. */
	endStep(): void;
	/** Open every async gate and let their continuations run. */
	releaseGates(): Promise<void>;
	/** Remove every observer subscription. */
	dispose(): void;
}

export function createRecordingBus(mode: ObserverMode, channels: readonly string[]): RecordingBus {
	const inner = createEventBus();
	const events: EventRecord[] = [];
	const pending: PendingEvidence[] = [];
	const identities = new WeakMap<object, number>();
	let nextIdentity = 1;
	let stepStart = 0;
	const gates: (() => void)[] = [];
	const transportThrows = (mode.faults ?? []).includes("transport-throws");
	let current: PendingEvidence | undefined;

	const identityOf = (value: unknown): number => {
		if (typeof value !== "object" || value === null) {
			return 0;
		}
		let id = identities.get(value);
		if (id === undefined) {
			id = nextIdentity++;
			identities.set(value, id);
		}
		return id;
	};

	const bus: EventBus = {
		emit(channel, data) {
			const record: EventRecord = { seq: events.length + 1, channel, payload: snapshot(data) };
			events.push(record);
			current = {
				seq: record.seq,
				identity: identityOf(data),
				unfrozenPaths: unfrozenPaths(data),
				listenerViews: {},
				mutations: [],
				retainedAtEnd: {},
				gatedPendingAtStepEnd: 0,
				gatedInvoked: 0,
				gatedSettled: 0,
				retained: new Map(),
			};
			pending.push(current);
			if (transportThrows) {
				throw new Error("conformance fault: transport-throws");
			}
			inner.emit(channel, data);
		},
		on: (channel, handler) => inner.on(channel, handler),
	};

	const unsubscribers: (() => void)[] = [];
	for (const [index, spec] of mode.observers.entries()) {
		const name = String(index);
		const listener = (data: unknown): void => {
			const evidence = current;
			if (evidence === undefined) {
				return;
			}
			evidence.listenerViews[name] = snapshot(data);
			switch (spec.behavior) {
				case "recorder":
					return;
				case "thrower":
					throw new Error("conformance observer: thrower");
				case "mutator": {
					const targets = spec.targets;
					for (const [path, target] of containersOf(data)) {
						if (targets === undefined || targets.includes(path)) {
							evidence.mutations.push({ observer: index, path, accepted: attemptMutation(target) });
						}
					}
					return;
				}
				case "retainer":
					evidence.retained.set(index, data);
					return;
				case "async-gated": {
					evidence.gatedInvoked++;
					const gate = new Promise<void>((resolve) => {
						gates.push(resolve);
					});
					// pi wraps every listener in an async try/catch that it never awaits from emit, so a
					// listener that returns at once and settles later is what an async listener is to schematic.
					void gate.then(() => {
						evidence.gatedSettled++;
					});
					return;
				}
			}
		};
		for (const channel of channels) {
			unsubscribers.push(inner.on(channel, listener));
		}
	}

	return {
		bus,
		events,
		evidence: () =>
			pending.map(({ gatedSettled: _settled, retained, ...item }) => ({
				...item,
				retainedAtEnd: Object.fromEntries([...retained].map(([index, value]) => [String(index), snapshot(value)])),
			})),
		endStep: () => {
			for (const item of pending.slice(stepStart)) {
				item.gatedPendingAtStepEnd = item.gatedInvoked - item.gatedSettled;
			}
			stepStart = pending.length;
		},
		releaseGates: async () => {
			for (const open of gates.splice(0)) {
				open();
			}
			await new Promise<void>((resolve) => {
				setImmediate(resolve);
			});
		},
		dispose: () => {
			for (const unsubscribe of unsubscribers.splice(0)) {
				unsubscribe();
			}
		},
	};
}
