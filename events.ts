/**
 * Public lifecycle events, contract `pi-events/v1` (issue #119).
 *
 * One entry point, `emitPublic(owner, channel, payload)`, sends a content-free payload on the
 * host bus (`pi.events`) that `bindPublicEvents` bound to `owner` (the extension instance's
 * `SchematicState`) at load. Emission never throws and never awaits a listener: the payload is
 * deep-copied and recursively frozen, then handed to the bus inside a try/catch that also covers
 * the stale-runtime throw of an invalidated `pi.events`. Pi's bus runs listeners synchronously up
 * to their first await and isolates their errors itself; that behavior is left unchanged.
 *
 * Call sites build explicit allowlisted payloads (never spread tool arguments, errors, state or
 * results), capture their lifecycle context (`captureLifecycleContext`) at the decision point, and
 * emit after the owning transition's internal reactions. No event is persisted, and nothing here
 * performs I/O or writes to the console. In-process reactions subscribe with `onSchematicFact`, which
 * runs at the same emission point before the bus and needs no bus at all.
 *
 * The normative contract is docs/contracts/pi-events-v1.md; the payload types live in
 * event-types.ts, the type-only consumer surface.
 */

import { randomUUID } from "node:crypto";
import type { SchematicEvent, SchematicEventChannel, SchematicEventMap, SchematicOrigin } from "./event-types.js";

/** The bus surface emission needs; `pi.events` satisfies it. */
export interface PublicEventBus {
	emit(channel: string, data: unknown): void;
}

/** Clock and ID sources; tests replace them with `__setPublicEventHooksForTests`. */
interface PublicEventHooks {
	/** Epoch milliseconds for `ts`. */
	epochNow(): number;
	/** Monotonic milliseconds for durations. */
	monotonicNow(): number;
	/** A fresh opaque ID. */
	newId(): string;
}

const defaultHooks: PublicEventHooks = {
	epochNow: () => Date.now(),
	monotonicNow: () => performance.now(),
	newId: () => randomUUID(),
};

const hooks: PublicEventHooks = { ...defaultHooks };

/** Test seam: replace one or more hooks; pass null to restore the defaults. */
export function __setPublicEventHooksForTests(next: Partial<PublicEventHooks> | null): void {
	Object.assign(hooks, defaultHooks, next);
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** What a call site passes for `channel`: the payload without `v` and `ts`, which emission adds. */
export type PublicEventInput<C extends SchematicEventChannel> = DistributiveOmit<SchematicEventMap[C], "v" | "ts">;

const buses = new WeakMap<object, PublicEventBus>();

/** Bind the host bus that `emitPublic(owner, …)` uses; index.ts binds `pi.events` to its state at load. */
export function bindPublicEvents(owner: object, bus: PublicEventBus): void {
	buses.set(owner, bus);
}

/**
 * A copy of `value` with every nested object and array frozen. An object member whose value is
 * undefined, a function, a symbol, a bigint or a cycle is dropped (an absent optional field is
 * omitted, contract §2). An array has no absent items: such an array item throws, so `emitPublic`
 * emits nothing rather than a payload with a fabricated `null` (no payload type allows one).
 */
export function freezeCopy(value: unknown, seen = new Set<object>()): unknown {
	if (typeof value !== "object" || value === null) {
		return typeof value === "function" || typeof value === "symbol" || typeof value === "bigint" ? undefined : value;
	}
	if (seen.has(value)) {
		return undefined;
	}
	seen.add(value);
	let copy: unknown;
	if (Array.isArray(value)) {
		const items: unknown[] = value;
		copy = items.map((item, index) => {
			const copied = freezeCopy(item, seen);
			if (copied === undefined) {
				throw new TypeError(`array item ${String(index)} has no JSON representation`);
			}
			return copied;
		});
	} else {
		const record: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) {
			const copied = freezeCopy(item, seen);
			if (copied !== undefined) {
				record[key] = copied;
			}
		}
		copy = record;
	}
	seen.delete(value);
	return Object.freeze(copy);
}

/** An in-process reaction to one schematic fact; receives the exact frozen payload the bus gets. */
type SchematicFactListener = (channel: SchematicEventChannel, payload: SchematicEvent) => void;

const internalListeners = new WeakMap<object, Set<SchematicFactListener>>();

/**
 * Internal reaction seam (issue #119; see #110): subscribe `listener` to every fact `owner` emits,
 * without the public bus. It runs synchronously at the same emission point, before the bus, with
 * the same frozen payload, and works whether or not a bus is bound, so internal correctness never
 * depends on subscribing to `pi.events`. A throwing listener is isolated; listeners are never
 * awaited. Not part of the package's public surface (event-types.ts). Returns the unsubscribe.
 */
export function onSchematicFact(owner: object, listener: SchematicFactListener): () => void {
	let listeners = internalListeners.get(owner);
	if (listeners === undefined) {
		listeners = new Set();
		internalListeners.set(owner, listeners);
	}
	const registered = listeners;
	registered.add(listener);
	return () => {
		registered.delete(listener);
	};
}

/**
 * Emit one public event. Adds `v: 1` and the epoch `ts`, copies and freezes the payload, hands it
 * to `owner`'s internal listeners (`onSchematicFact`), then to the bus bound to `owner`. An owner
 * with neither emits nothing. Never throws, never awaits.
 */
export function emitPublic<C extends SchematicEventChannel>(owner: object, channel: C, payload: PublicEventInput<C>): void {
	try {
		const bus = buses.get(owner);
		const listeners = internalListeners.get(owner);
		if (bus === undefined && (listeners === undefined || listeners.size === 0)) {
			return;
		}
		const frozen = freezeCopy({ v: 1, ts: hooks.epochNow(), ...payload }) as SchematicEventMap[C];
		if (listeners !== undefined) {
			for (const listener of [...listeners]) {
				try {
					listener(channel, frozen);
				} catch {
					// An internal reaction's failure must not reach the caller, other listeners or the bus.
				}
			}
		}
		bus?.emit(channel, frozen);
	} catch {
		// Fire-and-forget: a stale runtime, a throwing transport or a bad payload must not reach the caller.
	}
}

/**
 * A fact captured at its decision point whose emission waits until the owning transition's internal
 * reactions are done (contract docs/contracts/pi-events-v1.md §5). Build it with `publicFact`, emit a transition's facts in order with
 * `emitFacts`. A fact never throws.
 */
export type PublicFact = () => void;

/** A fact that does nothing (an absent lifecycle, or one already settled). */
export const NO_FACT: PublicFact = () => undefined;

/** Capture `payload` now as a fact for `channel`; `ts` is stamped when the fact is emitted. */
export function publicFact<C extends SchematicEventChannel>(owner: object, channel: C, payload: PublicEventInput<C>): PublicFact {
	return () => {
		emitPublic(owner, channel, payload);
	};
}

/** Emit `facts` in order. Never throws. */
export function emitFacts(facts: readonly PublicFact[]): void {
	for (const fact of facts) {
		try {
			fact();
		} catch {
			// A fact never throws; this guards the caller anyway.
		}
	}
}

/** Immutable identity and start clock of one lifecycle, captured at its opening decision. */
export interface LifecycleContext {
	/** The originating parent session; late facts keep it instead of a replacement session's. */
	readonly sessionId: string | null;
	/** Monotonic start, in milliseconds. */
	readonly startedAt: number;
}

/**
 * The explicit parent event context of a spawned child's tools (contract docs/contracts/pi-events-v1.md §4).
 * spawn/index.ts builds one per invocation (`childEventContext`) and passes it to the child's
 * notebook tools and readonly bash wrapper; facts those tools cause use `origin: "child"`, this
 * `spawnId` and this originating parent `sessionId` (never the child session the child's tool
 * context reports), on the parent's bus (the parent `SchematicState` the child tools share).
 * Absent context means a parent tool: `origin: "parent"`, `spawnId: null`, the session of `ctx`.
 */
export interface ChildEventContext {
	readonly origin: "child";
	/** The spawn tool call ID; joins spawn_attempt_start / spawn_end. */
	readonly spawnId: string;
	/** The parent session captured at spawn execution entry; null when unavailable. */
	readonly sessionId: string | null;
}

/** Where a session ID is read from: an extension context. */
export interface SessionSource {
	sessionManager?: { getSessionId?: () => string } | undefined;
}

/** The parent session ID `ctx` reports, or null when it is unavailable (including a stale context that throws). */
export function eventSessionId(ctx: SessionSource | undefined): string | null {
	try {
		const id = ctx?.sessionManager?.getSessionId?.();
		return typeof id === "string" && id !== "" ? id : null;
	} catch {
		return null;
	}
}

/** Who caused a notebook or readonly-guard fact, with the session it is attributed to. */
export type EventAttribution = SchematicOrigin & { readonly sessionId: string | null };

/** The attribution of a fact a tool causes now: a child's explicit `eventContext`, else the parent's `ctx`. */
export function eventAttribution(ctx: SessionSource | undefined, eventContext: ChildEventContext | undefined): EventAttribution {
	return eventContext === undefined
		? { sessionId: eventSessionId(ctx), origin: "parent", spawnId: null }
		: { sessionId: eventContext.sessionId, origin: "child", spawnId: eventContext.spawnId };
}

/** Capture the session and monotonic start of a lifecycle opening now. */
export function captureLifecycleContext(ctx: SessionSource | undefined): LifecycleContext {
	return Object.freeze({ sessionId: eventSessionId(ctx), startedAt: hooks.monotonicNow() });
}

/** Monotonic milliseconds since `lifecycle` opened, never negative. */
export function elapsedMs(lifecycle: LifecycleContext): number {
	return Math.max(0, hooks.monotonicNow() - lifecycle.startedAt);
}

/** A fresh opaque correlation ID (request IDs and similar process-memory identifiers). */
export function newPublicEventId(): string {
	return hooks.newId();
}

/** UTF-8 byte length of exact text, for the contract's byte-size fields. */
export function utf8Bytes(text: string): number {
	return Buffer.byteLength(text, "utf8");
}
