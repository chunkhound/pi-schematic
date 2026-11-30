// Handoff, request and watchdog adapter actions: model tool-call dispatch with pi's block
// semantics, assistant messages, turn ends whose boundary pi persists (with persistence faults),
// tree navigation and `/new` session replacement. See contracts/pi-events/v1/adapter-protocol.md
// "Actions".

import type { SessionBoundaryDraft, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { callHandlers, handoffToolResult, turnEndEvent } from "../../unit/helpers.js";
import { getHandlers, getTool } from "../../unit/test-host.js";
import { snapshot } from "../payload-probes.js";
import type { Json, Step } from "../protocol.js";
import { objectArg, optionalStringArg, recordOutcome, stringArg, type ActionHandler, type PiWorld } from "../world.js";

/** A tool call as a fixture names it: `{ id, name, args? }`. */
interface FixtureCall {
	id: string;
	name: string;
	args: Record<string, Json>;
}

function callsArg(step: Step): FixtureCall[] {
	const value = step.calls;
	if (!Array.isArray(value)) {
		throw new Error(`${step.act}: argument calls must be an array`);
	}
	return value.map((item) => {
		if (item === null || typeof item !== "object" || Array.isArray(item) || typeof item.id !== "string" || typeof item.name !== "string") {
			throw new Error(`${step.act}: each call needs a string id and name, got ${JSON.stringify(item)}`);
		}
		const args = item.args ?? {};
		if (typeof args !== "object" || Array.isArray(args)) {
			throw new Error(`${step.act}: call args must be an object`);
		}
		return { id: item.id, name: item.name, args };
	});
}

/** The assistant message pi ends before running `calls`: one `message_end` to every handler. */
const assistantMessage: ActionHandler = async (world, step) => {
	const calls = callsArg(step);
	const message = { role: "assistant", content: calls.map((call) => ({ type: "toolCall", id: call.id, name: call.name, arguments: call.args })) };
	// The fixture's message stands in for pi's typed assistant message; handlers read only these members.
	await callHandlers(world.pi, "message_end", { type: "message_end", message }, world.ctx());
};

/**
 * One tool call as pi dispatches a model's call: every `tool_call` handler in registration order
 * until the first that blocks (pi's runner stops there), then, unless blocked, the tool itself.
 */
const modelToolCall: ActionHandler = async (world, step) => {
	const name = stringArg(step, "name");
	const callId = stringArg(step, "callId");
	const args = objectArg(step, "args");
	const ctx = world.ctx();
	let blocked: { reason: string | null; terminate: boolean } | null = null;
	for (const handler of getHandlers(world.pi, "tool_call")) {
		const result = await handler({ type: "tool_call", toolCallId: callId, toolName: name, input: args }, ctx);
		if (result?.block === true) {
			blocked = { reason: result.reason ?? null, terminate: result.terminate ?? false };
			break;
		}
	}
	const as = optionalStringArg(step, "as") ?? `tool.${callId}`;
	if (blocked !== null) {
		world.record(as, { ok: true, value: { blocked: true, reason: blocked.reason, terminate: blocked.terminate } });
		return;
	}
	await recordOutcome(world, as, async () => {
		const result = await getTool(world.pi, name).execute(callId, args, undefined, undefined, world.ctx());
		const details: unknown = result.details;
		return { content: result.content, details, terminate: result.terminate ?? null };
	});
};

const DROPS = ["boundary", "cut", "successor", "notebook"] as const;
type Drop = (typeof DROPS)[number];

function dropArg(step: Step): Drop | undefined {
	const value = optionalStringArg(step, "drop");
	if (value === undefined) {
		return undefined;
	}
	const drop = DROPS.find((candidate) => candidate === value);
	if (drop === undefined) {
		throw new Error(`endTurn: unknown drop ${value}`);
	}
	return drop;
}

function toolResultsArg(step: Step): TurnEndEvent["toolResults"] {
	const value = step.toolResults ?? [];
	if (!Array.isArray(value)) {
		throw new Error("endTurn: toolResults must be an array");
	}
	return value.map((item) => {
		if (item === null || typeof item !== "object" || Array.isArray(item) || typeof item.callId !== "string") {
			throw new Error(`endTurn: each tool result needs a string callId, got ${JSON.stringify(item)}`);
		}
		return handoffToolResult(item.callId, item.isError === true);
	});
}

/** Persist boundary drafts on the current branch as pi's boundary commit does. */
function persistDrafts(world: PiWorld, drafts: readonly SessionBoundaryDraft[]): void {
	const manager = world.sessionManager;
	for (const draft of drafts) {
		switch (draft.type) {
			case "custom":
				manager.appendCustomEntry(draft.customType, draft.data);
				break;
			case "custom_message":
				manager.appendCustomMessageEntry(draft.customType, draft.content, draft.display, draft.details);
				break;
			case "compaction":
				manager.appendCompaction(draft.summary, draft.firstKeptEntryId ?? null, 0, draft.details, true);
				break;
			case "context_edit":
				manager.appendContextEdit(draft.targetId, draft.replacement);
				break;
		}
	}
}

/**
 * The turn's `turn_end`: every handler in order with pi's boundary chaining (each sees the entries
 * and `continue` the previous returned), then pi's commit of the final entries to the branch.
 * `drop` arms a later-extension fault: `boundary` (nothing persists), `cut` (everything but the cut
 * persists), `successor` (the cut persists without its successor) or `notebook` (the notebook
 * drafts are dropped); `laterCompaction` appends
 * an unrelated compaction after the commit.
 */
const endTurn: ActionHandler = async (world, step) => {
	const outcomeValue = optionalStringArg(step, "outcome") ?? "completed";
	if (outcomeValue !== "completed" && outcomeValue !== "aborted" && outcomeValue !== "error") {
		throw new Error(`endTurn: unknown outcome ${outcomeValue}`);
	}
	const drop = dropArg(step);
	const ctx = world.ctx();
	let entries: SessionBoundaryDraft[] = [];
	let shouldContinue = false;
	for (const handler of getHandlers(world.pi, "turn_end")) {
		const event = turnEndEvent({ toolResults: toolResultsArg(step), outcome: outcomeValue, entries, continue: shouldContinue });
		const result = await handler(event, ctx);
		if (result?.entries !== undefined) {
			entries = result.entries;
		}
		if (result?.continue !== undefined) {
			shouldContinue = result.continue;
		}
	}
	const kept = entries.filter((draft) => {
		switch (drop) {
			case "boundary":
				return false;
			case "cut":
				return draft.type !== "compaction";
			case "successor":
				return !(draft.type === "custom_message" && draft.customType === "pi-schematic-handoff");
			case "notebook":
				return draft.type !== "custom";
			case undefined:
				return true;
		}
	});
	persistDrafts(world, kept);
	if (step.laterCompaction === true) {
		world.sessionManager.appendCompaction("unrelated compaction", null, 0, undefined, true);
	}
	world.record(optionalStringArg(step, "as") ?? "event.turn_end", { ok: true, value: snapshot({ continue: shouldContinue, entries: entries.length }) });
};

/** Navigate the session tree (`to`: `"root"`, or the 0-based index of a branch entry to keep as leaf), then deliver `session_tree`. */
const navigateTree: ActionHandler = async (world, step) => {
	const manager = world.sessionManager;
	const oldLeafId = manager.getLeafId();
	const to = step.to;
	if (to === "root") {
		manager.resetLeaf();
	} else if (typeof to === "number") {
		const entry = manager.getBranch().at(to);
		if (entry === undefined) {
			throw new Error(`navigateTree: the branch has no entry ${String(to)}`);
		}
		manager.branch(entry.id);
	} else {
		throw new Error(`navigateTree: to must be "root" or an entry index, got ${JSON.stringify(to)}`);
	}
	const ctx = world.ctx();
	for (const handler of getHandlers(world.pi, "session_tree")) {
		await handler({ type: "session_tree", newLeafId: manager.getLeafId(), oldLeafId }, ctx);
	}
};

/**
 * `/new` as pi performs it: `session_shutdown` (reason `new`) on the outgoing session, replacement
 * by a fresh empty session (the next `given.newSessionIds` ID), then `session_start` (reason `new`).
 * This host keeps one extension instance across the replacement; pi loads a fresh one.
 */
const newSession: ActionHandler = async (world) => {
	const outgoing = world.ctx();
	for (const handler of getHandlers(world.pi, "session_shutdown")) {
		await handler({ type: "session_shutdown", reason: "new" }, outgoing);
	}
	world.replaceSession();
	const incoming = world.ctx();
	for (const handler of getHandlers(world.pi, "session_start")) {
		await handler({ type: "session_start", reason: "new" }, incoming);
	}
};

/**
 * One provider request's `context` hook over an empty conversation; records only what the
 * extension appended (`{ customType, content }` per message), without host timestamps.
 */
const contextHook: ActionHandler = async (world, step) => {
	const results = await callHandlers(world.pi, "context", { type: "context", messages: [] }, world.ctx());
	const appended = results.flatMap((result) => {
		if (result === null || typeof result !== "object" || !("messages" in result) || !Array.isArray(result.messages)) {
			return [];
		}
		const messages: unknown[] = result.messages;
		return messages.map((message) => {
			const { customType, content } = message !== null && typeof message === "object" ? (message as { customType?: unknown; content?: unknown }) : {};
			return { customType: customType ?? null, content: content ?? null };
		});
	});
	world.record(optionalStringArg(step, "as") ?? "event.context", snapshot(appended));
};

export const HANDOFF_ACTIONS: Record<string, ActionHandler> = {
	contextHook,
	assistantMessage,
	modelToolCall,
	endTurn,
	navigateTree,
	newSession,
};
