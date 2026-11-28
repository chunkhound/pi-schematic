// The world a pi adapter action works with, and argument helpers for action handlers.

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, ExtensionToolContext, ExtensionUIContext, ModelRegistry, SessionManager } from "@earendil-works/pi-coding-agent";
import type { TestPI } from "../unit/test-host.js";
import type { RecordingBus } from "./bus.js";
import { snapshot } from "./payload-probes.js";
import type { Given, Json, Step } from "./protocol.js";

/** Context usage as the host reports it to `ctx.getContextUsage()`. */
interface HostContextUsage {
	tokens: number | null;
	percent: number | null;
	contextWindow: number;
}

/** What an action handler works with: the loaded extension and the host around it. */
export interface PiWorld {
	readonly pi: TestPI;
	readonly given: Given;
	/** The current session; a `/new` replacement swaps it (`replaceSession`). */
	readonly sessionManager: SessionManager;
	/** Replace the session with a fresh empty one, taking the next `given.newSessionIds` ID. */
	replaceSession(): void;
	/** How often extension code called `ctx.abort()`. */
	aborts: number;
	/** A fresh command/tool context over the current host state. */
	ctx(): ExtensionCommandContext & ExtensionToolContext;
	/** Record a named observation (a JSON snapshot of `value`). */
	record(name: string, value: unknown): void;
	/** Advance the injected clocks. */
	advanceClock(ms: number): void;
	contextUsage: HostContextUsage | null;
	hasUI: boolean;
	/** The parent model `ctx.model` reports (spawn family setup); undefined means none configured. */
	hostModel: Model<Api> | undefined;
	/** The registry `ctx.modelRegistry` reports (spawn family setup); undefined means unavailable. */
	hostModelRegistry: ModelRegistry | undefined;
	/** The working directory `ctx.cwd` reports (Model Groups project scope, prompt directories). */
	cwd: string;
	/** What `ctx.isProjectTrusted()` reports; default false. */
	projectTrusted: boolean;
	/** What `ctx.ui.custom` runs (a family action installs it); undefined rejects as unavailable. */
	customUi: ExtensionUIContext["custom"] | undefined;
	/** Run `cleanup` when the adapter closes (restores test seams a family action installed). */
	onClose(cleanup: () => void): void;
	readonly bus: RecordingBus;
}

export type ActionHandler = (world: PiWorld, step: Step) => Promise<void>;

/** A string argument of `step`; throws, naming the action and argument, unless present. */
export function stringArg(step: Step, name: string): string {
	const value = step[name];
	if (typeof value !== "string") {
		throw new Error(`${step.act}: argument ${name} must be a string, got ${JSON.stringify(value)}`);
	}
	return value;
}

/** An optional string argument of `step`. */
export function optionalStringArg(step: Step, name: string): string | undefined {
	return step[name] === undefined ? undefined : stringArg(step, name);
}

/** A number argument of `step`. */
export function numberArg(step: Step, name: string): number {
	const value = step[name];
	if (typeof value !== "number") {
		throw new Error(`${step.act}: argument ${name} must be a number, got ${JSON.stringify(value)}`);
	}
	return value;
}

/** An object argument of `step` (default `{}` when absent). */
export function objectArg(step: Step, name: string): Record<string, Json> {
	const value = step[name] ?? {};
	if (typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`${step.act}: argument ${name} must be an object, got ${JSON.stringify(value)}`);
	}
	return value;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Run `body`, recording `{ ok: true, value }` or `{ ok: false, error }` under `name`; never throws. */
export async function recordOutcome(world: PiWorld, name: string, body: () => Promise<unknown>): Promise<void> {
	try {
		const value = await body();
		world.record(name, { ok: true, value: snapshot(value) });
	} catch (error) {
		world.record(name, { ok: false, error: errorText(error) });
	}
}
