/**
 * real-host-events-observer.ts — An ordinary extension the real-host harness loads after
 * schematic and the probe. It subscribes to the real `pi.events` bus for every `schematic:*`
 * channel of contract pi-events/v1 (and the probe's bus-ping channel) and appends one JSON record
 * per delivery to the file `EVENTS_LOG_ENV_VAR` names: the channel, a JSON snapshot of the payload
 * and whether the payload was deeply frozen on delivery.
 *
 * Its first listener on each channel is the transport recorder (`event` and `evidence` records).
 * `EVENTS_OBSERVERS_ENV_VAR` may list observer behaviors of the conformance adapter protocol
 * (§6: recorder, thrower, mutator, retainer, async-gated), attached after the recorder in that
 * order; they record what they saw (`view`), mutation attempts (`mutation`) and async gates
 * (`gated`). Two commands support the real-host conformance adapter: `/e2e-events-step-end`
 * records how many async gates are still pending, `/e2e-events-release` opens them and records
 * what retainers still hold. State lives on `globalThis`, so the instances a session replacement
 * loads share one sequence and one store.
 *
 * It records externally only: no session entries, messages, notifications or tools, and it never
 * writes to stdout or stderr (it runs inside the pi process; a thrower's error is pi's bus to
 * report). Listeners never await; the async-gated one starts a continuation that settles on release.
 *
 * As the contract asks of listeners (docs/contracts/pi-events-v1.md §1), no listener does I/O: a
 * listener only buffers its records, and a microtask queued at the first buffered record appends
 * them once the emitting call stack has unwound. A microtask runs before any later I/O of the
 * process (an RPC response, a SIGKILL from a later model call), so the log stays complete and in
 * delivery order for every reader. The commands flush synchronously before they return; pi awaits
 * a command handler before it reports the command handled, so a reader that awaited the command
 * sees every record it wrote (including `/e2e-events-release`'s `retained` records).
 */

import { appendFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { asPromise } from "../../as-promise.js";
import { attemptMutation, containersOf, deliveryBranchView, isBranchViewEntry, snapshot, unfrozenPaths } from "../conformance/payload-probes.js";
import {
	EVENTS_COMMAND,
	EVENTS_LOG_ENV_VAR,
	EVENTS_OBSERVERS_ENV_VAR,
	isJsonObject,
	OBSERVED_EVENT_CHANNELS,
	PROBE_PING_CHANNEL,
	type BranchEntryView,
	type ObservedEventRecord,
	type ObserverBehaviorSpec,
} from "./real-host-protocol.js";

function parseObservers(raw: string | undefined): ObserverBehaviorSpec[] {
	if (raw === undefined || raw === "") {
		return [];
	}
	const parsed: unknown = JSON.parse(raw);
	if (!Array.isArray(parsed)) {
		throw new Error(`${EVENTS_OBSERVERS_ENV_VAR} is not a JSON array`);
	}
	return parsed.map((item: unknown): ObserverBehaviorSpec => {
		if (!isJsonObject(item)) {
			throw new Error(`${EVENTS_OBSERVERS_ENV_VAR} item is not an object`);
		}
		const { behavior, targets } = item;
		if (behavior !== "recorder" && behavior !== "thrower" && behavior !== "mutator" && behavior !== "retainer" && behavior !== "async-gated") {
			throw new Error(`${EVENTS_OBSERVERS_ENV_VAR}: unknown behavior ${JSON.stringify(behavior)}`);
		}
		const list = Array.isArray(targets) ? targets.filter((target): target is string => typeof target === "string") : undefined;
		return list === undefined ? { behavior } : { behavior, targets: list };
	});
}

/** Shared by every instance in this process (a session replacement loads a new one). */
interface ObserverStore {
	seq: number;
	identities: WeakMap<object, number>;
	nextIdentity: number;
	/** Async gates, each with the seq of the event it was opened for. */
	gates: { seq: number; open: () => void; settled: boolean }[];
	/** Gate seqs already reported by a step end. */
	reportedThrough: number;
	retained: { seq: number; observer: number; value: unknown }[];
}

const STORE_KEY = Symbol.for("pi-schematic-e2e.events-observer");

type ObserverGate = ObserverStore["gates"][number];
type RetainedPayload = ObserverStore["retained"][number];

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

function isObserverGate(value: unknown): value is ObserverGate {
	return isJsonObject(value) && isCount(value.seq) && typeof value.open === "function" && typeof value.settled === "boolean";
}

function isRetainedPayload(value: unknown): value is RetainedPayload {
	return isJsonObject(value) && isCount(value.seq) && isCount(value.observer) && "value" in value;
}

/** Whether `value` is an ObserverStore another observer instance created: every field is checked. */
function isObserverStore(value: unknown): value is ObserverStore {
	return (
		isJsonObject(value) &&
		isCount(value.seq) &&
		value.identities instanceof WeakMap &&
		isCount(value.nextIdentity) &&
		Array.isArray(value.gates) &&
		value.gates.every(isObserverGate) &&
		isCount(value.reportedThrough) &&
		Array.isArray(value.retained) &&
		value.retained.every(isRetainedPayload)
	);
}

function store(): ObserverStore {
	const existing: unknown = Reflect.get(globalThis, STORE_KEY);
	if (isObserverStore(existing)) {
		return existing;
	}
	const created: ObserverStore = { seq: 0, identities: new WeakMap(), nextIdentity: 1, gates: [], reportedThrough: 0, retained: [] };
	Reflect.set(globalThis, STORE_KEY, created);
	return created;
}

/**
 * The current branch's extension and boundary entries (custom entries, custom messages and
 * compactions; messages and host bookkeeping are left out) as content-free views: type, custom
 * type and handoff join only.
 */
function branchView(ctx: ExtensionContext | undefined): BranchEntryView[] | null {
	try {
		if (ctx === undefined) {
			return null;
		}
		return ctx.sessionManager
			.getBranch()
			.filter(isBranchViewEntry)
			.map((entry): BranchEntryView => deliveryBranchView(entry));
	} catch {
		return null;
	}
}

export default function realHostEventsObserver(pi: ExtensionAPI): void {
	const logPath = process.env[EVENTS_LOG_ENV_VAR];
	if (logPath === undefined || logPath === "") {
		throw new Error(`${EVENTS_LOG_ENV_VAR} is not set`);
	}
	const observers = parseObservers(process.env[EVENTS_OBSERVERS_ENV_VAR]);
	const shared = store();
	let buffered: string[] = [];
	const flush = () => {
		if (buffered.length > 0) {
			const text = buffered.join("");
			buffered = [];
			appendFileSync(logPath, text);
		}
	};
	const log = (record: ObservedEventRecord) => {
		if (buffered.length === 0) {
			queueMicrotask(flush);
		}
		buffered.push(JSON.stringify(record) + "\n");
	};
	const identityOf = (value: unknown): number => {
		if (typeof value !== "object" || value === null) {
			return 0;
		}
		let id = shared.identities.get(value);
		if (id === undefined) {
			id = shared.nextIdentity++;
			shared.identities.set(value, id);
		}
		return id;
	};
	// The session this instance runs in, read at delivery: what schematic already persisted.
	let sessionCtx: ExtensionContext | undefined;
	pi.on("session_start", (_event, ctx) => {
		sessionCtx = ctx;
	});
	const channels = [...OBSERVED_EVENT_CHANNELS, PROBE_PING_CHANNEL];
	for (const channel of channels) {
		// The transport recorder: first on the channel, so it captures each emission before any observer.
		pi.events.on(channel, (data) => {
			const seq = ++shared.seq;
			const unfrozen = unfrozenPaths(data);
			log({ kind: "event", seq, channel, payload: snapshot(data), deepFrozen: unfrozen.length === 0 });
			log({ kind: "evidence", seq, identity: identityOf(data), unfrozenPaths: unfrozen, branch: branchView(sessionCtx) });
		});
		for (const [index, spec] of observers.entries()) {
			pi.events.on(channel, (data) => {
				const seq = shared.seq;
				log({ kind: "view", seq, observer: index, view: snapshot(data) });
				switch (spec.behavior) {
					case "recorder":
						return;
					case "thrower":
						throw new Error("real-host observer: thrower");
					case "mutator":
						for (const [path, target] of containersOf(data)) {
							if (spec.targets === undefined || spec.targets.includes(path)) {
								log({ kind: "mutation", seq, observer: index, path, accepted: attemptMutation(target) });
							}
						}
						return;
					case "retainer":
						shared.retained.push({ seq, observer: index, value: data });
						return;
					case "async-gated": {
						log({ kind: "gated", seq });
						const gate: ObserverGate = { seq, open: () => undefined, settled: false };
						const opened = new Promise<void>((resolve) => {
							gate.open = () => {
								resolve();
							};
						});
						shared.gates.push(gate);
						// A listener that returns at once and settles later is what an async listener is to
						// schematic: pi's bus never awaits the continuation, which settles only on release.
						void opened.then(() => {
							gate.settled = true;
						});
						return;
					}
				}
			});
		}
	}
	pi.registerCommand(EVENTS_COMMAND.stepEnd, {
		description: "Record, per event since the previous step end, how many async-gated observers are still pending",
		handler: () =>
			asPromise(() => {
				const pending: Record<string, number> = {};
				for (const gate of shared.gates) {
					if (gate.seq > shared.reportedThrough && !gate.settled) {
						pending[String(gate.seq)] = (pending[String(gate.seq)] ?? 0) + 1;
					}
				}
				shared.reportedThrough = shared.seq;
				log({ kind: "stepEnd", through: shared.seq, pending });
				flush();
			}),
	});
	pi.registerCommand(EVENTS_COMMAND.release, {
		description: "Open every async gate and record what each retainer still holds",
		handler: async () => {
			for (const gate of shared.gates.splice(0)) {
				gate.open();
			}
			await new Promise<void>((resolve) => {
				setImmediate(resolve);
			});
			for (const { seq, observer, value } of shared.retained.splice(0)) {
				log({ kind: "retained", seq, observer, view: snapshot(value) });
			}
			flush();
		},
	});
	log({ kind: "subscribed", channels });
	flush();
}
