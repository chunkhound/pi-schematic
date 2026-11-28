// Family-neutral adapter actions: session lifecycle, tool calls, commands, host events, clock,
// context usage and runtime faults. See contracts/pi-events/v1/adapter-protocol.md "Actions".

import { callHandlers } from "../../unit/helpers.js";
import { getCommand, getHandlers, getTool, invalidateTestHost, type HostEvent, type HostEventName } from "../../unit/test-host.js";
import { numberArg, objectArg, optionalStringArg, recordOutcome, stringArg, type ActionHandler } from "../world.js";

const SESSION_START_REASONS = ["startup", "reload", "new", "resume", "fork"] as const;

function sessionStartReason(value: string): HostEvent<"session_start">["reason"] {
	const reason = SESSION_START_REASONS.find((candidate) => candidate === value);
	if (reason === undefined) {
		throw new Error(`sessionStart: unknown reason ${value}`);
	}
	return reason;
}

const sessionStart: ActionHandler = async (world, step) => {
	const reason = sessionStartReason(optionalStringArg(step, "reason") ?? "startup");
	const ctx = world.ctx();
	for (const handler of getHandlers(world.pi, "session_start")) {
		await handler({ type: "session_start", reason }, ctx);
	}
};

const tool: ActionHandler = async (world, step) => {
	const name = stringArg(step, "name");
	const callId = stringArg(step, "callId");
	const args = objectArg(step, "args");
	await recordOutcome(world, optionalStringArg(step, "as") ?? `tool.${callId}`, async () => {
		const result = await getTool(world.pi, name).execute(callId, args, undefined, undefined, world.ctx());
		const details: unknown = result.details;
		return { content: result.content, details, terminate: result.terminate ?? null };
	});
};

const command: ActionHandler = async (world, step) => {
	const name = stringArg(step, "name");
	const args = optionalStringArg(step, "args") ?? "";
	await recordOutcome(world, optionalStringArg(step, "as") ?? `command.${name}`, async () => {
		await getCommand(world.pi, name).handler(args, world.ctx());
		return null;
	});
};

// Events a fixture may dispatch with a JSON payload. The payload is the fixture's: the adapter does
// not complete it, so a fixture supplies every member the handlers read.
const HOST_EVENTS = [
	"tool_call",
	"tool_result",
	"turn_start",
	"turn_end",
	"message_end",
	"agent_end",
	"agent_settled",
	"session_tree",
	"session_shutdown",
	"context",
	"input",
] as const;

function hostEventName(value: string): HostEventName {
	const name = HOST_EVENTS.find((candidate) => candidate === value);
	if (name === undefined) {
		throw new Error(`hostEvent: unsupported event ${value}`);
	}
	return name;
}

/** Dispatch one pi event to every schematic handler for it, in registration order, recording their results. */
const hostEvent: ActionHandler = async (world, step) => {
	const event = hostEventName(stringArg(step, "event"));
	const payload: unknown = { ...objectArg(step, "payload"), type: event };
	// The fixture's JSON payload stands in for pi's typed event; handlers read only the members it supplies.
	await recordOutcome(world, optionalStringArg(step, "as") ?? `event.${event}`, () => callHandlers(world.pi, event, payload, world.ctx()));
};

const advanceClock: ActionHandler = (world, step) => {
	world.advanceClock(numberArg(step, "ms"));
	return Promise.resolve();
};

const setContextUsage: ActionHandler = (world, step) => {
	const usage = step.usage;
	if (usage === null) {
		world.contextUsage = null;
		return Promise.resolve();
	}
	const value = objectArg(step, "usage");
	world.contextUsage = {
		tokens: typeof value.tokens === "number" ? value.tokens : null,
		percent: typeof value.percent === "number" ? value.percent : null,
		contextWindow: typeof value.contextWindow === "number" ? value.contextWindow : 0,
	};
	return Promise.resolve();
};

/** Invalidate the extension runtime as pi does on session replacement; later `pi.*` calls throw. */
const invalidateRuntime: ActionHandler = (world) => {
	invalidateTestHost(world.pi, "conformance: runtime invalidated");
	return Promise.resolve();
};

export const COMMON_ACTIONS: Record<string, ActionHandler> = {
	sessionStart,
	tool,
	command,
	hostEvent,
	advanceClock,
	setContextUsage,
	invalidateRuntime,
};
