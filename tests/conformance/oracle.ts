// The pi-events/v1 assertion oracle: decides whether observed traces satisfy a fixture's
// assertions, as contracts/pi-events/v1/assertions.md defines them. It reads only the contract
// artifacts (manifest and JSON Schemas) and the traces; it imports no production code, so a
// defect in the implementation cannot make its own expectations.
//
// Schema validation uses TypeBox's JSON Schema compiler (an existing devDependency), not a
// bespoke engine.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Compile } from "typebox/compile";
import type { Validator } from "typebox/compile";
import {
	isJson,
	type Assertions,
	type EventPattern,
	type EventRecord,
	type Fixture,
	type Json,
	type JsonObject,
	type Matcher,
	type ObserverMode,
	type Operand,
	type Trace,
} from "./protocol.js";

export const CONTRACT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "contracts", "pi-events", "v1");

interface ChannelEntry {
	schema: string;
	discriminator: string | null;
}

interface LifecycleEntry {
	name: string;
	key: string;
	start: { channel: string; values: string[] | null }[];
	terminal: { channel: string; values: string[] | null }[];
}

interface Manifest {
	contract: string;
	fixtureProtocol: number;
	fixtureSchema: string;
	fixtureRoot: string;
	fixtureFamilies: string[];
	coverage: string;
	channels: Record<string, ChannelEntry>;
	lifecycles: LifecycleEntry[];
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJson(path: string): unknown {
	return JSON.parse(readFileSync(path, "utf8"));
}

// The manifest is a contract artifact the oracle trusts structurally once these members check out.
function isManifest(value: unknown): value is Manifest {
	return (
		isObject(value) &&
		isObject(value.channels) &&
		Array.isArray(value.lifecycles) &&
		Array.isArray(value.fixtureFamilies) &&
		typeof value.fixtureSchema === "string" &&
		typeof value.fixtureRoot === "string" &&
		typeof value.coverage === "string"
	);
}

function asManifest(value: unknown): Manifest {
	if (!isManifest(value)) {
		throw new Error("manifest.json lacks channels, lifecycles or fixture locations");
	}
	return value;
}

export interface Contract {
	manifest: Manifest;
	validators: Map<string, Validator>;
}

let loaded: Contract | undefined;

/** The manifest and one compiled validator per channel, loaded once. */
export function loadContract(): Contract {
	if (loaded === undefined) {
		const manifest = asManifest(readJson(join(CONTRACT_DIR, "manifest.json")));
		const validators = new Map<string, Validator>();
		for (const [channel, entry] of Object.entries(manifest.channels)) {
			validators.set(channel, compileSchema(readJson(join(CONTRACT_DIR, entry.schema))));
		}
		loaded = { manifest, validators };
	}
	return loaded;
}

/** Compile a plain JSON Schema document. */
export function compileSchema(schema: unknown): Validator {
	if (!isObject(schema)) {
		throw new Error("A JSON Schema document must be an object.");
	}
	return Compile(schema);
}

// ── Values ────────────────────────────────────────────────────────────

function deepEqual(left: unknown, right: unknown): boolean {
	if (left === right) {
		return true;
	}
	if (Array.isArray(left) && Array.isArray(right)) {
		return left.length === right.length && left.every((item, index) => deepEqual(item, right[index]));
	}
	if (isObject(left) && isObject(right)) {
		const keys = Object.keys(left);
		return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && deepEqual(left[key], right[key]));
	}
	return false;
}

function show(value: unknown): string {
	return value === undefined ? "undefined" : JSON.stringify(value);
}

/** `value` as JSON: payloads and observations are JSON snapshots, so anything else is an oracle error. */
function asJson(value: unknown): Json {
	if (!isJson(value)) {
		throw new Error(`Not a JSON value: ${show(value)}`);
	}
	return value;
}

// ── Matchers ──────────────────────────────────────────────────────────

type Bindings = Map<string, Json>;

const TYPE_TESTS: Record<string, (value: unknown) => boolean> = {
	string: (value) => typeof value === "string",
	id: (value) => typeof value === "string" && value !== "",
	integer: (value) => Number.isInteger(value),
	number: (value) => typeof value === "number" && Number.isFinite(value),
	boolean: (value) => typeof value === "boolean",
	null: (value) => value === null,
	array: (value) => Array.isArray(value),
	object: (value) => isObject(value),
};

function operatorOf(matcher: Matcher): string | undefined {
	if (!isObject(matcher)) {
		return undefined;
	}
	const keys = Object.keys(matcher);
	return keys.length >= 1 && keys.every((key) => key.startsWith("$")) ? keys[0] : undefined;
}

/**
 * Match `actual` against `matcher` (assertions.md "Matchers"). Returns the first mismatch, or null.
 * Variables bind on first use and must be equal on every later use.
 */
function match(matcher: Matcher, actual: unknown, bindings: Bindings, path = ""): string | null {
	const op = operatorOf(matcher);
	if (op !== undefined && isObject(matcher)) {
		const operand = matcher[op];
		switch (op) {
			case "$any": {
				const check = typeof operand === "string" && Object.hasOwn(TYPE_TESTS, operand) ? TYPE_TESTS[operand] : undefined;
				if (check === undefined) {
					return `${path || "/"}: unknown $any type ${show(operand)}`;
				}
				return check(actual) ? null : `${path || "/"}: expected any ${show(operand)}, got ${show(actual)}`;
			}
			case "$var": {
				if (typeof operand !== "string") {
					return `${path || "/"}: $var needs a name`;
				}
				const bound = bindings.get(operand);
				if (bound === undefined) {
					bindings.set(operand, asJson(actual));
					return null;
				}
				return deepEqual(bound, actual) ? null : `${path || "/"}: $${operand} is ${show(bound)}, got ${show(actual)}`;
			}
			case "$literal":
				return deepEqual(operand, actual) ? null : `${path || "/"}: expected ${show(operand)}, got ${show(actual)}`;
			case "$range": {
				if (!isObject(operand) || typeof actual !== "number" || !Number.isFinite(actual)) {
					return `${path || "/"}: expected a finite number in ${show(operand)}, got ${show(actual)}`;
				}
				const min = typeof operand.min === "number" ? operand.min : -Infinity;
				const max = typeof operand.max === "number" ? operand.max : Infinity;
				const integerOk = operand.integer !== true || Number.isInteger(actual);
				return actual >= min && actual <= max && integerOk ? null : `${path || "/"}: ${show(actual)} not in ${show(operand)}`;
			}
			case "$oneOf": {
				if (!Array.isArray(operand)) {
					return `${path || "/"}: $oneOf needs an array`;
				}
				for (const candidate of operand) {
					const trial = new Map(bindings);
					if (match(candidate, actual, trial, path) === null) {
						for (const [key, value] of trial) {
							bindings.set(key, value);
						}
						return null;
					}
				}
				return `${path || "/"}: ${show(actual)} matches none of ${show(operand)}`;
			}
			case "$partial": {
				if (!isObject(operand) || !isObject(actual)) {
					return `${path || "/"}: $partial expects an object, got ${show(actual)}`;
				}
				return matchProperties(operand, actual, bindings, path, false);
			}
			case "$absent":
				return `${path || "/"}: $absent is only valid as an object property`;
			default:
				return `${path || "/"}: unknown matcher ${op}`;
		}
	}
	if (Array.isArray(matcher)) {
		if (!Array.isArray(actual)) {
			return `${path || "/"}: expected an array, got ${show(actual)}`;
		}
		if (matcher.length !== actual.length) {
			return `${path || "/"}: expected ${matcher.length} items, got ${actual.length}`;
		}
		for (const [index, item] of matcher.entries()) {
			const failure = match(item, actual[index], bindings, `${path}/${index}`);
			if (failure !== null) {
				return failure;
			}
		}
		return null;
	}
	if (isObject(matcher)) {
		if (!isObject(actual)) {
			return `${path || "/"}: expected an object, got ${show(actual)}`;
		}
		return matchProperties(matcher, actual, bindings, path, true);
	}
	return matcher === actual ? null : `${path || "/"}: expected ${show(matcher)}, got ${show(actual)}`;
}

function isAbsentMatcher(matcher: Matcher): boolean {
	return isObject(matcher) && Object.keys(matcher).length === 1 && matcher.$absent === true;
}

function matchProperties(expected: JsonObject, actual: Record<string, unknown>, bindings: Bindings, path: string, closed: boolean): string | null {
	for (const [key, matcher] of Object.entries(expected)) {
		if (isAbsentMatcher(matcher)) {
			if (Object.hasOwn(actual, key)) {
				return `${path}/${key}: must be absent, got ${show(actual[key])}`;
			}
			continue;
		}
		if (!Object.hasOwn(actual, key)) {
			return `${path}/${key}: missing`;
		}
		const failure = match(matcher, actual[key], bindings, `${path}/${key}`);
		if (failure !== null) {
			return failure;
		}
	}
	if (closed) {
		const extra = Object.keys(actual).filter((key) => !Object.hasOwn(expected, key));
		if (extra.length > 0) {
			return `${path || "/"}: unexpected field(s) ${extra.join(", ")}`;
		}
	}
	return null;
}

// ── Selectors ─────────────────────────────────────────────────────────

const EVENT_SELECTOR = /^event\(([a-z_:-]+)(?:,([A-Za-z0-9_.-]+))?\)(?:\[([0-9]+)\])?((?:\.[A-Za-z0-9_-]+)*)$/;
const OBSERVATION_SELECTOR = /^observation\(([A-Za-z0-9_.-]+)\)((?:\.[A-Za-z0-9_-]+)*)$/;

interface EventSelection {
	events: EventRecord[];
	path: string[];
}

function selectEvents(selector: string, trace: Trace, contract: Contract): EventSelection {
	const parsed = EVENT_SELECTOR.exec(selector);
	if (parsed === null) {
		throw new Error(`Malformed event selector ${selector}`);
	}
	const [, channel] = parsed;
	const value = parsed[2] as string | undefined;
	const index = parsed[3] as string | undefined;
	const rest = parsed[4];
	const entry: ChannelEntry | undefined = Object.hasOwn(contract.manifest.channels, channel) ? contract.manifest.channels[channel] : undefined;
	if (entry === undefined) {
		throw new Error(`Selector ${selector} names a channel the manifest lacks`);
	}
	if (value !== undefined && entry.discriminator === null) {
		throw new Error(`Selector ${selector} filters a channel without a discriminator`);
	}
	let events = trace.events.filter((event) => {
		if (event.channel !== channel) {
			return false;
		}
		return value === undefined || (entry.discriminator !== null && isObject(event.payload) && event.payload[entry.discriminator] === value);
	});
	if (index !== undefined) {
		const picked = events.at(Number(index));
		events = picked === undefined ? [] : [picked];
	}
	return { events, path: rest === "" ? [] : rest.slice(1).split(".") };
}

function walk(value: unknown, path: string[], selector: string): unknown {
	let current = value;
	for (const segment of path) {
		if (Array.isArray(current) && /^[0-9]+$/.exec(segment) !== null) {
			current = current[Number(segment)];
		} else if (isObject(current) && Object.hasOwn(current, segment)) {
			current = current[segment];
		} else {
			throw new Error(`${selector}: no ${segment} in ${show(current)}`);
		}
	}
	return current;
}

/** The single value a value selector denotes; throws unless it denotes exactly one. */
function resolveValue(selector: string, trace: Trace, contract: Contract): unknown {
	const observation = OBSERVATION_SELECTOR.exec(selector);
	if (observation !== null) {
		const [, name, rest] = observation;
		if (!Object.hasOwn(trace.observations, name)) {
			throw new Error(`${selector}: the adapter reported no observation ${name}`);
		}
		return walk(trace.observations[name], rest === "" ? [] : rest.slice(1).split("."), selector);
	}
	const selection = selectEvents(selector, trace, contract);
	if (selection.events.length !== 1) {
		throw new Error(`${selector} selects ${selection.events.length} events; a value selector needs exactly one`);
	}
	return walk(selection.events[0].payload, selection.path, selector);
}

function resolveOperand(operand: Operand, trace: Trace, contract: Contract, bindings: Bindings): unknown {
	if (typeof operand === "string") {
		return resolveValue(operand, trace, contract);
	}
	if ("$var" in operand) {
		if (!bindings.has(operand.$var)) {
			throw new Error(`$${operand.$var} is not bound`);
		}
		return bindings.get(operand.$var);
	}
	return operand.$literal;
}

// ── Checks ────────────────────────────────────────────────────────────

function checkSchemas(trace: Trace, contract: Contract, failures: string[]): void {
	for (const event of trace.events) {
		const validator = contract.validators.get(event.channel);
		if (validator === undefined) {
			failures.push(`event #${event.seq}: channel ${event.channel} is not in the contract`);
			continue;
		}
		if (!validator.Check(event.payload)) {
			const errors = validator
				.Errors(event.payload)
				.slice(0, 3)
				.map((error) => `${error.instancePath || "/"} ${error.message}`);
			failures.push(`event #${event.seq} (${event.channel}) violates its schema: ${errors.join("; ")}; payload ${show(event.payload)}`);
		}
	}
}

function patternFailure(pattern: EventPattern, event: EventRecord, bindings: Bindings): string | null {
	if (pattern.channel !== event.channel) {
		return `channel ${event.channel}, expected ${pattern.channel}`;
	}
	return match(pattern.payload, event.payload, bindings);
}

function checkTrace(patterns: EventPattern[], exhaustive: boolean, trace: Trace, bindings: Bindings, failures: string[]): void {
	if (exhaustive) {
		if (patterns.length !== trace.events.length) {
			failures.push(`trace has ${trace.events.length} events, expected exactly ${patterns.length}: ${show(trace.events.map((event) => event.channel))}`);
		}
		for (const [index, pattern] of patterns.entries()) {
			const event = trace.events.at(index);
			if (event === undefined) {
				break;
			}
			const failure = patternFailure(pattern, event, bindings);
			if (failure !== null) {
				failures.push(`trace[${index}]: ${failure}`);
			}
		}
		return;
	}
	// Ordered subsequence: each pattern matches the earliest later event it can.
	let next = 0;
	for (const [index, pattern] of patterns.entries()) {
		let found = false;
		while (next < trace.events.length) {
			const trial = new Map(bindings);
			const event = trace.events[next++];
			if (patternFailure(pattern, event, trial) === null) {
				for (const [key, value] of trial) {
					bindings.set(key, value);
				}
				found = true;
				break;
			}
		}
		if (!found) {
			failures.push(`trace[${index}] (${pattern.channel} ${show(pattern.payload)}) has no matching event in order`);
			return;
		}
	}
}

function searchText(value: unknown, sentinel: string, path: string, hits: string[]): void {
	if (typeof value === "string") {
		if (value.includes(sentinel)) {
			hits.push(path || "/");
		}
		return;
	}
	if (typeof value === "number" || typeof value === "boolean") {
		if (String(value).includes(sentinel)) {
			hits.push(path || "/");
		}
		return;
	}
	if (Array.isArray(value)) {
		value.forEach((item, index) => {
			searchText(item, sentinel, `${path}/${index}`, hits);
		});
		return;
	}
	if (isObject(value)) {
		for (const [key, item] of Object.entries(value)) {
			if (key.includes(sentinel)) {
				hits.push(`${path}/${key} (key)`);
			}
			searchText(item, sentinel, `${path}/${key}`, hits);
		}
	}
}

function checkPrivacy(sentinels: string[], trace: Trace, failures: string[]): void {
	for (const event of trace.events) {
		for (const sentinel of sentinels) {
			const hits: string[] = [];
			searchText(event.payload, sentinel, "", hits);
			if (event.channel.includes(sentinel)) {
				hits.push("channel");
			}
			for (const hit of hits) {
				failures.push(`event #${event.seq} (${event.channel}) leaks sentinel ${show(sentinel)} at ${hit}`);
			}
		}
	}
}

function inSet(event: EventRecord, set: { channel: string; values: string[] | null }[], contract: Contract): boolean {
	return set.some((entry) => {
		if (entry.channel !== event.channel) {
			return false;
		}
		if (entry.values === null) {
			return true;
		}
		const discriminator = contract.manifest.channels[entry.channel].discriminator;
		const tag = discriminator !== null && isObject(event.payload) ? event.payload[discriminator] : undefined;
		return typeof tag === "string" && entry.values.includes(tag);
	});
}

function checkTerminals(mode: "exactlyOne" | "atMostOne", trace: Trace, contract: Contract, failures: string[]): void {
	for (const lifecycle of contract.manifest.lifecycles) {
		const keys = new Map<string, { starts: number[]; terminals: number[] }>();
		for (const [position, event] of trace.events.entries()) {
			const isStart = inSet(event, lifecycle.start, contract);
			const isTerminal = inSet(event, lifecycle.terminal, contract);
			if (!isStart && !isTerminal) {
				continue;
			}
			const key = isObject(event.payload) ? event.payload[lifecycle.key] : undefined;
			if (typeof key !== "string") {
				continue;
			}
			const entry = keys.get(key) ?? { starts: [], terminals: [] };
			if (isStart) {
				entry.starts.push(position);
			}
			if (isTerminal) {
				entry.terminals.push(position);
			}
			keys.set(key, entry);
		}
		for (const [key, { starts, terminals }] of keys) {
			const label = `${lifecycle.name} ${lifecycle.key}=${key}`;
			if (starts.filter((position) => !terminals.includes(position)).length > 1) {
				failures.push(`${label} has ${starts.length} start events`);
			}
			if (terminals.length > 1) {
				failures.push(`${label} has ${terminals.length} terminal events`);
			}
			if (mode === "exactlyOne" && terminals.length === 0) {
				failures.push(`${label} has no terminal event`);
			}
			const firstTerminal = terminals.at(0);
			if (firstTerminal !== undefined && starts.some((position) => position > firstTerminal)) {
				failures.push(`${label} has a start after its terminal`);
			}
		}
	}
}

function guarded(failures: string[], body: () => void): void {
	try {
		body();
	} catch (error) {
		failures.push(error instanceof Error ? error.message : String(error));
	}
}

/** Evaluate one trace (one observer mode) against `assertions`; returns every failure. */
export function evaluateTrace(assertions: Assertions, trace: Trace, contract: Contract = loadContract()): string[] {
	const failures: string[] = [];
	const bindings: Bindings = new Map();
	if (assertions.schema !== false) {
		checkSchemas(trace, contract, failures);
	}
	if (assertions.trace !== undefined) {
		checkTrace(assertions.trace, assertions.noUnexpectedEvents === true, trace, bindings, failures);
	} else if (assertions.noUnexpectedEvents === true && trace.events.length > 0) {
		failures.push(`expected no events, got ${show(trace.events.map((event) => event.channel))}`);
	}
	for (const selector of assertions.absent ?? []) {
		guarded(failures, () => {
			const { events } = selectEvents(selector, trace, contract);
			if (events.length > 0) {
				failures.push(`${selector} must be absent; found ${events.length}`);
			}
		});
	}
	for (const { select, n } of assertions.count ?? []) {
		guarded(failures, () => {
			const { events } = selectEvents(select, trace, contract);
			if (events.length !== n) {
				failures.push(`${select} occurs ${events.length} times, expected ${n}`);
			}
		});
	}
	for (const [before, after] of assertions.order ?? []) {
		guarded(failures, () => {
			const first = selectEvents(before, trace, contract).events;
			const second = selectEvents(after, trace, contract).events;
			if (first.length === 0 || second.length === 0) {
				failures.push(`order ${before} < ${after}: ${first.length === 0 ? before : after} selects no event`);
				return;
			}
			const lastBefore = Math.max(...first.map((event) => event.seq));
			const firstAfter = Math.min(...second.map((event) => event.seq));
			if (!(lastBefore < firstAfter)) {
				failures.push(`order ${before} < ${after} violated (#${lastBefore} is not before #${firstAfter})`);
			}
		});
	}
	for (const [name, selector] of Object.entries(assertions.bind ?? {})) {
		guarded(failures, () => {
			const value = asJson(resolveValue(selector, trace, contract));
			const bound = bindings.get(name);
			if (bound !== undefined && !deepEqual(bound, value)) {
				failures.push(`bind ${name}: ${selector} is ${show(value)}, already bound to ${show(bound)}`);
			}
			bindings.set(name, value);
		});
	}
	for (const [left, right] of assertions.equal ?? []) {
		guarded(failures, () => {
			const a = resolveOperand(left, trace, contract, bindings);
			const b = resolveOperand(right, trace, contract, bindings);
			if (!deepEqual(a, b)) {
				failures.push(`equal ${show(left)} = ${show(right)}: ${show(a)} != ${show(b)}`);
			}
		});
	}
	if (assertions.forbidPayloadText !== undefined) {
		checkPrivacy(assertions.forbidPayloadText, trace, failures);
	}
	if (assertions.terminals !== undefined) {
		checkTerminals(assertions.terminals, trace, contract, failures);
	}
	if (assertions.allEvents !== undefined) {
		const matcher = assertions.allEvents;
		for (const event of trace.events) {
			const failure = match(matcher, event.payload, new Map(bindings));
			if (failure !== null) {
				failures.push(`event #${event.seq} (${event.channel}) fails allEvents: ${failure}`);
			}
		}
	}
	for (const [name, matcher] of Object.entries(assertions.observations ?? {})) {
		if (!Object.hasOwn(trace.observations, name)) {
			failures.push(`the adapter reported no observation ${name}`);
			continue;
		}
		const failure = match(matcher, trace.observations[name], bindings);
		if (failure !== null) {
			failures.push(`observation ${name}: ${failure}`);
		}
	}
	return failures;
}

/** One observer mode's trace, as the runner collected it. */
export interface ModeTrace {
	mode: ObserverMode;
	trace: Trace;
}

/** Evaluate the cross-mode `observerIsolation` assertions; the first trace is the baseline. */
function evaluateIsolation(assertions: Assertions, traces: ModeTrace[]): string[] {
	const isolation = assertions.observerIsolation;
	const failures: string[] = [];
	if (isolation === undefined) {
		return failures;
	}
	const [baseline, ...others] = traces;
	if (baseline.mode.observers.length > 0 || (baseline.mode.faults ?? []).length > 0) {
		failures.push(`the first observer mode (${baseline.mode.name}) must be the no-observer baseline`);
	}
	for (const { mode, trace } of others) {
		if (isolation.sameObservations === true) {
			for (const name of new Set([...Object.keys(baseline.trace.observations), ...Object.keys(trace.observations)])) {
				if (!deepEqual(baseline.trace.observations[name], trace.observations[name])) {
					failures.push(
						`mode ${mode.name}: observation ${name} differs from baseline: ${show(trace.observations[name])} != ${show(baseline.trace.observations[name])}`,
					);
				}
			}
		}
		if (isolation.sameEvents === true) {
			const strip = (events: EventRecord[]) => events.map((event) => ({ channel: event.channel, payload: event.payload }));
			if (!deepEqual(strip(baseline.trace.events), strip(trace.events))) {
				failures.push(`mode ${mode.name}: recorded events differ from baseline`);
			}
		}
	}
	for (const { mode, trace } of traces) {
		const evidence = trace.evidence;
		const needsEvidence =
			isolation.sameListenerViews === true ||
			isolation.mutationsRejected === true ||
			isolation.freshPayloads === true ||
			isolation.deepFrozen === true ||
			isolation.retainedUnchanged === true ||
			isolation.asyncObserversNotAwaited === true;
		if (!needsEvidence) {
			continue;
		}
		if (evidence === undefined) {
			failures.push(`mode ${mode.name}: the adapter reported no in-process evidence`);
			continue;
		}
		const payloads = new Map(trace.events.map((event) => [event.seq, event.payload]));
		const identities = new Set<number>();
		for (const item of evidence) {
			const recorded = payloads.get(item.seq);
			if (isolation.freshPayloads === true) {
				if (identities.has(item.identity)) {
					failures.push(`mode ${mode.name}: event #${item.seq} reuses an emitted payload object`);
				}
				identities.add(item.identity);
			}
			if (isolation.deepFrozen === true && item.unfrozenPaths.length > 0) {
				failures.push(`mode ${mode.name}: event #${item.seq} is not deeply frozen at ${item.unfrozenPaths.join(", ")}`);
			}
			if (isolation.sameListenerViews === true) {
				for (const [observer, view] of Object.entries(item.listenerViews)) {
					if (!deepEqual(view, recorded)) {
						failures.push(`mode ${mode.name}: observer ${observer} saw ${show(view)} for event #${item.seq}, emitted ${show(recorded)}`);
					}
				}
			}
			if (isolation.mutationsRejected === true) {
				for (const attempt of item.mutations.filter((mutation) => mutation.accepted)) {
					failures.push(`mode ${mode.name}: observer ${attempt.observer} changed ${attempt.path || "/"} of event #${item.seq}`);
				}
			}
			if (isolation.retainedUnchanged === true) {
				for (const [observer, retained] of Object.entries(item.retainedAtEnd)) {
					if (!deepEqual(retained, recorded)) {
						failures.push(`mode ${mode.name}: observer ${observer} retained event #${item.seq} changed to ${show(retained)}`);
					}
				}
			}
			if (isolation.asyncObserversNotAwaited === true && item.gatedInvoked > 0 && item.gatedPendingAtStepEnd < item.gatedInvoked) {
				failures.push(`mode ${mode.name}: event #${item.seq}: an async-gated observer settled before its step returned`);
			}
		}
	}
	return failures;
}

/** Every failure of `fixture` over the traces of its observer modes, the baseline first. */
export function evaluateFixture(fixture: Fixture, traces: ModeTrace[], contract: Contract = loadContract()): string[] {
	const failures: string[] = [];
	for (const { mode, trace } of traces) {
		for (const failure of evaluateTrace(fixture.assert, trace, contract)) {
			failures.push(`[${mode.name}] ${failure}`);
		}
	}
	failures.push(...evaluateIsolation(fixture.assert, traces));
	return failures;
}
