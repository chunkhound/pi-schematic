// Types of the portable pi-events/v1 conformance protocol: fixtures, adapter operations and the
// observed trace. The grammar is defined in contracts/pi-events/v1/assertions.md and
// adapter-protocol.md; these types are the TypeScript reading of those documents.
//
// This module imports nothing: neither production code nor a test runner.

/** A JSON value as fixtures and traces carry it. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export type JsonObject = Record<string, Json>;

/** Whether `value` is a JSON value (finite numbers only). */
export function isJson(value: unknown): value is Json {
	if (value === null || typeof value === "boolean" || typeof value === "string") {
		return true;
	}
	if (typeof value === "number") {
		return Number.isFinite(value);
	}
	if (Array.isArray(value)) {
		return value.every(isJson);
	}
	return typeof value === "object" && Object.values(value).every(isJson);
}

/** Observer behaviors an adapter attaches, in order, after its transport recorder. */
type ObserverBehavior = "recorder" | "thrower" | "mutator" | "retainer" | "async-gated";

interface ObserverSpec {
	behavior: ObserverBehavior;
	/** Mutator only: JSON-pointer paths it tries to change ("" is the payload root). */
	targets?: string[];
}

/** A named set of observers the fixture runs under; `[]` is the no-observer baseline. */
export interface ObserverMode {
	name: string;
	observers: ObserverSpec[];
	/** Environmental faults armed for the whole run, such as "transport-throws". */
	faults?: string[];
}

/** One semantic action; `act` names an entry of the adapter's action registry. */
export interface Step {
	act: string;
	[argument: string]: Json | undefined;
}

/** Deterministic controls the adapter applies at open. */
export interface Given {
	/** Parent session ID the host reports; omitted means the host's own. */
	sessionId?: string;
	/** Session IDs a `/new` replacement takes, in order. */
	newSessionIds?: string[];
	/** True: the host reports no session ID. */
	sessionUnavailable?: boolean;
	clock?: { epochMs: number; monotonicMs: number };
	/** Prefix for injected opaque IDs: `<prefix>1`, `<prefix>2`, ... */
	idPrefix?: string;
	/** Further adapter-defined setup, keyed by name. */
	[setup: string]: Json | undefined;
}

export interface Fixture {
	id: string;
	contract: "pi-events/v1";
	protocol: 1;
	title: string;
	/** Requirement IDs of coverage.json this fixture covers. */
	requirements: string[];
	/** Capabilities the adapter must report; a missing one makes the fixture unsupported, not passed. */
	requires: string[];
	given?: Given;
	/** Observer modes; the runner adds the `baseline` (no observers) mode first when absent. */
	observerModes?: ObserverMode[];
	steps: Step[];
	assert: Assertions;
}

/** A matcher inside an expected payload or observation; see assertions.md "Matchers". */
export type Matcher = Json;

export interface EventPattern {
	channel: string;
	payload: Matcher;
}

export type Operand = string | { $var: string } | { $literal: Json };

export interface Assertions {
	schema?: boolean;
	trace?: EventPattern[];
	noUnexpectedEvents?: boolean;
	absent?: string[];
	count?: { select: string; n: number }[];
	order?: [string, string][];
	bind?: Record<string, string>;
	equal?: [Operand, Operand][];
	forbidPayloadText?: string[];
	terminals?: "exactlyOne" | "atMostOne";
	allEvents?: Matcher;
	observations?: Record<string, Matcher>;
	observerIsolation?: {
		sameObservations?: boolean;
		sameEvents?: boolean;
		sameListenerViews?: boolean;
		mutationsRejected?: boolean;
		freshPayloads?: boolean;
		deepFrozen?: boolean;
		retainedUnchanged?: boolean;
		asyncObserversNotAwaited?: boolean;
	};
}

/** One emission the transport recorder captured. `seq` is capture metadata, not a payload field. */
export interface EventRecord {
	seq: number;
	channel: string;
	/** JSON snapshot of the payload as emitted. */
	payload: Json;
}

/** In-process evidence for one emission; JS lanes only. */
export interface EmissionEvidence {
	seq: number;
	/** Identity number of the emitted object; equal numbers mean a reused object. */
	identity: number;
	/** JSON-pointer paths of objects and arrays that were not frozen at emission. */
	unfrozenPaths: string[];
	/** JSON snapshot each observer saw on entry, by observer index; mutators report theirs before mutating. */
	listenerViews: Record<string, Json>;
	/** Mutation attempts by mutators, with whether the payload accepted them. */
	mutations: { observer: number; path: string; accepted: boolean }[];
	/** Retainer snapshots taken when the trace is observed (after the last step), by observer index. */
	retainedAtEnd: Record<string, Json>;
	/** Async-gated observers whose gate was still closed when the step that emitted this finished. */
	gatedPendingAtStepEnd: number;
	gatedInvoked: number;
}

/** What `observe` returns for one run of one observer mode. */
export interface Trace {
	events: EventRecord[];
	observations: Record<string, Json>;
	/** Present when the adapter has the `in-process-evidence` capability. */
	evidence?: EmissionEvidence[];
}

/** The operations an adapter implements; see adapter-protocol.md. */
export interface Adapter {
	readonly capabilities: readonly string[];
	readonly actions: readonly string[];
	open(given: Given, mode: ObserverMode): Promise<void>;
	act(step: Step): Promise<void>;
	observe(): Promise<Trace>;
	close(): Promise<void>;
}

export type AdapterFactory = () => Adapter;
