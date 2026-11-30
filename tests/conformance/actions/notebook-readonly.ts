// Notebook and readonly adapter actions: the `--readonly` flag, the readonly shortcut, seeded
// branch entries, the readonly bash backend, concurrent notebook writes held at the write lock and
// session persistence faults. See contracts/pi-events/v1/adapter-protocol.md "Notebook, readonly,
// Model Groups and frontmatter actions".
//
// Every action drives the real extension; the adapter decides nothing about events.

import { __setOsSandboxBackendForTests } from "../../../os-sandbox.js";
import { getShortcut, getTool } from "../../unit/test-host.js";
import { snapshot } from "../payload-probes.js";
import type { Step } from "../protocol.js";
import { objectArg, optionalStringArg, recordOutcome, stringArg, type ActionHandler } from "../world.js";
import { deliverResetNow } from "./reset.js";

function enumArg<T extends string>(step: Step, name: string, values: readonly T[]): T {
	const value = stringArg(step, name);
	const found = values.find((candidate) => candidate === value);
	if (found === undefined) {
		throw new Error(`${step.act}: ${name} must be one of ${values.join(", ")}, got ${value}`);
	}
	return found;
}

/** Content from `content`, or `line` repeated `repeat` times joined by `join` (default "\n") plus `suffix`. */
function contentArg(step: Step): string {
	if (typeof step.content === "string") {
		return step.content;
	}
	const spec = objectArg(step, "generate");
	const line = typeof spec.line === "string" ? spec.line : "";
	const repeat = typeof spec.repeat === "number" ? spec.repeat : 1;
	const join = typeof spec.join === "string" ? spec.join : "\n";
	const prefix = typeof spec.prefix === "string" ? spec.prefix : "";
	const suffix = typeof spec.suffix === "string" ? spec.suffix : "";
	return prefix + Array.from({ length: repeat }, () => line).join(join) + suffix;
}

/** The `--readonly` CLI flag value the extension reads. */
const setFlag: ActionHandler = (world, step) => {
	const name = stringArg(step, "name");
	const value = step.value ?? null;
	const original = world.pi.getFlag.bind(world.pi);
	Object.defineProperty(world.pi, "getFlag", {
		configurable: true,
		writable: true,
		value: (flag: string) => (flag === name ? value : original(flag)),
	});
	return Promise.resolve();
};

/** Press the readonly shortcut (ctrl+shift+r) while the agent is idle. */
const shortcut: ActionHandler = async (world, step) => {
	await recordOutcome(world, optionalStringArg(step, "as") ?? "shortcut", async () => {
		await getShortcut(world.pi, "ctrl+shift+r").handler(world.ctx());
		return null;
	});
};

/** Append a custom entry to the current branch as another session (or an earlier run) persisted it. */
const seedEntry: ActionHandler = (world, step) => {
	world.sessionManager.appendCustomEntry(stringArg(step, "customType"), objectArg(step, "data"));
	return Promise.resolve();
};

/** The readonly bash backend the guard sees: `bwrap`, `sandbox-exec` or `none` (classifier only). */
const sandboxBackend: ActionHandler = (world, step) => {
	__setOsSandboxBackendForTests(enumArg(step, "backend", ["bwrap", "sandbox-exec", "none"] as const));
	world.onClose(() => {
		__setOsSandboxBackendForTests(null);
	});
	return Promise.resolve();
};

/**
 * `notebook_write` calls, all started in the same tick (so they queue on the write lock in order)
 * and awaited together. Each write is `{ callId, page, content }` or `{ callId, page, generate:
 * { line, repeat, join, prefix, suffix } }`; each outcome is recorded under `tool.<callId>`.
 * `whileQueued` (`new` or `tree`) delivers that reset synchronously while every write still waits
 * on the lock (a reset racing queued writes).
 */
const notebookWrites: ActionHandler = async (world, step) => {
	const writes = Array.isArray(step.writes) ? step.writes : [];
	const tool = getTool(world.pi, "notebook_write");
	const started = writes.map((item) => {
		if (item === null || typeof item !== "object" || Array.isArray(item)) {
			throw new Error(`${step.act}: each write must be an object`);
		}
		const write: Step = { act: step.act, ...item };
		const callId = stringArg(write, "callId");
		const args = { name: stringArg(write, "page"), content: contentArg(write) };
		return recordOutcome(world, `tool.${callId}`, async () => {
			const result = await tool.execute(callId, args, undefined, undefined, world.ctx());
			return snapshot({ content: result.content, details: result.details });
		});
	});
	if (step.whileQueued !== undefined) {
		deliverResetNow(world, step.whileQueued, step.act);
	}
	await Promise.all(started);
};

/** Environmental persistence fault: the next `count` (default 1) `pi.appendEntry` calls of `customType` throw. */
const appendFault: ActionHandler = (world, step) => {
	const customType = stringArg(step, "customType");
	let remaining = typeof step.count === "number" ? step.count : 1;
	const append = world.pi.appendEntry.bind(world.pi);
	Object.defineProperty(world.pi, "appendEntry", {
		configurable: true,
		writable: true,
		value: (type: string, data?: unknown) => {
			if (type === customType && remaining > 0) {
				remaining -= 1;
				throw new Error("conformance fault: session persistence failed");
			}
			append(type, data);
		},
	});
	return Promise.resolve();
};

export const NOTEBOOK_READONLY_ACTIONS: Record<string, ActionHandler> = {
	setFlag,
	shortcut,
	seedEntry,
	sandboxBackend,
	notebookWrites,
	appendFault,
};
