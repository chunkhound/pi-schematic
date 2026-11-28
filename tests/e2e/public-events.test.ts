/**
 * Real-host public-event lane: an ordinary observer extension (`real-host-events-observer.ts`)
 * loaded into the real pi CLI next to schematic subscribes to the real `pi.events` bus and records
 * deliveries externally. It proves the subscription and cross-extension delivery, and each family
 * adds its schematic-emitted joins here (issue #119).
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../paths.js";
import { isObserverListenerError, REAL_HOST_TEST_TIMEOUT_MS, withRealHost } from "./real-host.js";
import {
	CHILD_REPLY_TEXT,
	cutHandoffId,
	isJsonObject,
	OBSERVED_EVENT_CHANNELS,
	PROBE_COMMAND,
	PROBE_PING_CHANNEL,
	type ObservedEventRecord,
} from "./real-host-protocol.js";
import { HANDOFF_SUCCESSOR_CUSTOM_TYPE } from "../../handoff/format.js";
import { canUseOsSandbox } from "../../os-sandbox.js";

/** The payloads the observer recorded on `channel`, in delivery order. */
function payloadsOn(records: ObservedEventRecord[], channel: string): Record<string, unknown>[] {
	return records.flatMap((record) => (record.kind === "event" && record.channel === channel && isJsonObject(record.payload) ? [record.payload] : []));
}

describe("public events on the real pi.events bus", { timeout: REAL_HOST_TEST_TIMEOUT_MS }, () => {
	it("the observer error filter accepts only the intentional thrower's error", () => {
		const intentional = {
			type: "extension_error",
			extensionPath: join(REPO_ROOT, "tests", "e2e", "real-host-events-observer.ts"),
			event: "events:schematic:notebook",
			error: "real-host observer: thrower",
		};
		expect(isObserverListenerError(intentional)).toBe(true);
		for (const genuine of [
			{ ...intentional, error: "ENOSPC: observer log write failed" },
			{ ...intentional, extensionPath: join(REPO_ROOT, "index.ts") },
			{ ...intentional, event: "command:e2e-events-release" },
			{ ...intentional, event: "events:unrelated" },
			{ ...intentional, type: "other_error" },
		]) {
			expect(isObserverListenerError(genuine)).toBe(false);
		}
	});

	it("the observer subscribes to exactly the contract's channels", () => {
		const manifest: unknown = JSON.parse(readFileSync(join(REPO_ROOT, "contracts", "pi-events", "v1", "manifest.json"), "utf8"));
		const channels = isJsonObject(manifest) && isJsonObject(manifest.channels) ? Object.keys(manifest.channels) : [];
		expect([...OBSERVED_EVENT_CHANNELS].sort()).toStrictEqual(channels.sort());
	});

	it("an ordinary extension receives frozen payloads emitted by another extension, and records nothing on the branch", async (t) =>
		withRealHost(t, async (host) => {
			const subscribed = host.observedEvents().filter((record) => record.kind === "subscribed");
			expect(subscribed, "the observer loaded and subscribed once").toStrictEqual([
				{ kind: "subscribed", channels: [...OBSERVED_EVENT_CHANNELS, PROBE_PING_CHANNEL] },
			]);
			const { entries: before } = await host.entries();
			await host.command(`/${PROBE_COMMAND.eventsPing} first`);
			await host.command(`/${PROBE_COMMAND.eventsPing} second`);
			const pings = host.observedEvents().filter((record) => record.kind === "event" && record.channel === PROBE_PING_CHANNEL);
			// Session start already delivered schematic's own facts; the pings follow them in delivery order.
			const head = pings.at(0);
			const first = head?.kind === "event" ? head.seq : 0;
			expect(pings).toStrictEqual([
				{ kind: "event", seq: first, channel: PROBE_PING_CHANNEL, payload: { ping: "first", nested: { ok: true } }, deepFrozen: true },
				{ kind: "event", seq: first + 1, channel: PROBE_PING_CHANNEL, payload: { ping: "second", nested: { ok: true } }, deepFrozen: true },
			]);
			const { entries: after } = await host.entries();
			expect(after, "the observer adds no session entries").toStrictEqual(before);
		}));

	it("a /handoff answered by a lone handoff call emits staged then completed, joined by handoffId to the persisted cut and successor", async (t) =>
		withRealHost(t, async (host) => {
			await host.arm([{ name: "handoff", arguments: { context: "SENTINEL-CONTEXT-E2E" } }]);
			await host.turn("/handoff SENTINEL-DIRECTION-E2E", 1);

			const records = host.observedEvents();
			const { entries } = await host.entries();
			const cutIds = entries.flatMap((entry) => {
				const id = cutHandoffId(entry);
				return id === null ? [] : [id];
			});
			const successorIds = entries.flatMap((entry) =>
				entry.type === "custom_message" && entry.customType === HANDOFF_SUCCESSOR_CUSTOM_TYPE && isJsonObject(entry.details) ? [entry.details.handoffId] : [],
			);
			const [handoffId] = cutIds;
			expect(typeof handoffId, "exactly one persisted cut").toBe("string");
			expect(successorIds, "the persisted successor joins the cut").toStrictEqual([handoffId]);

			// One staged lifecycle, closed once, joined to the persisted cut and successor; the
			// request opens and is fulfilled by that handoff.
			const pick = (payload: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.map((key) => [key, payload[key]]));
			const handoffs = payloadsOn(records, "schematic:handoff");
			const requests = payloadsOn(records, "schematic:handoff_request");
			expect({
				handoffs: handoffs.map((payload) => pick(payload, ["phase", "handoffId", "trigger", "instructionSource", "successorRan"])),
				durationOk: handoffs.map((payload) => (typeof payload.durationMs === "number" ? payload.durationMs >= 0 : "none")),
				requests: requests.map((payload) => pick(payload, ["action", "source", "handoffId"])),
				sameRequest: requests.length === 2 && typeof requests[0].requestId === "string" && requests[0].requestId === requests[1].requestId,
			}).toStrictEqual({
				handoffs: [
					{ phase: "staged", handoffId, trigger: "requested", instructionSource: "human", successorRan: undefined },
					{ phase: "completed", handoffId, trigger: "requested", instructionSource: "human", successorRan: true },
				],
				durationOk: ["none", true],
				requests: [
					{ action: "requested", source: "command", handoffId: undefined },
					{ action: "fulfilled", source: "command", handoffId },
				],
				sameRequest: true,
			});

			const schematic = records.filter((record) => record.kind === "event" && record.channel.startsWith("schematic:"));
			expect(
				{ leaks: JSON.stringify(schematic).includes("SENTINEL"), unfrozen: schematic.filter((record) => record.kind === "event" && !record.deepFrozen) },
				"no instruction or context text reaches a payload, and every payload is deeply frozen",
			).toStrictEqual({ leaks: false, unfrozen: [] });
		}));

	it("a spawn emits one attempt start then one success end, joined by spawnId to the tool call, with the parent session and no prompt or answer text", async (t) =>
		withRealHost(t, async (host) => {
			const prompt = "SENTINEL-SPAWN-PROMPT é";
			await host.script(
				[
					{ name: "spawn", arguments: { prompt } },
					{ text: "done", inputTokens: 50000 },
				],
				1,
			);
			const { entries } = await host.entries();
			const spawnCallIds = entries.flatMap((entry) =>
				entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "spawn" ? [entry.message.toolCallId] : [],
			);
			const { sessionId } = await host.client.getState();
			const records = host.observedEvents();
			const pick = (payload: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.map((key) => [key, payload[key]]));
			const starts = payloadsOn(records, "schematic:spawn_attempt_start");
			const ends = payloadsOn(records, "schematic:spawn_end");
			const order = records.flatMap((record) => (record.kind === "event" && record.channel.startsWith("schematic:spawn") ? [record.channel] : []));
			const schematic = records.filter((record) => record.kind === "event" && record.channel.startsWith("schematic:"));
			const [spawnId] = spawnCallIds;
			expect({
				spawnCallIds: spawnCallIds.length,
				order,
				starts: starts.map((payload) => pick(payload, ["sessionId", "spawnId", "attempt", "route", "promptBytes", "liveChildren"])),
				startChildId: starts.map((payload) => typeof payload.childSessionId === "string"),
				ends: ends.map((payload) => pick(payload, ["sessionId", "spawnId", "attempts", "outcome", "route", "resultBytes", "truncated", "errorKind"])),
				sameChild: starts.length === 1 && ends.length === 1 && starts[0].childSessionId === ends[0].childSessionId,
				durationOk: ends.map((payload) => typeof payload.durationMs === "number" && payload.durationMs >= 0),
				leaks: JSON.stringify(schematic).includes("SENTINEL") || JSON.stringify(schematic).includes(CHILD_REPLY_TEXT),
				unfrozen: schematic.filter((record) => record.kind === "event" && !record.deepFrozen).length,
			}).toStrictEqual({
				spawnCallIds: 1,
				order: ["schematic:spawn_attempt_start", "schematic:spawn_end"],
				starts: [{ sessionId, spawnId, attempt: 1, route: { status: "inherited" }, promptBytes: Buffer.byteLength(prompt, "utf8"), liveChildren: 1 }],
				startChildId: [true],
				ends: [
					{
						sessionId,
						spawnId,
						attempts: 1,
						outcome: "success",
						route: { status: "inherited" },
						resultBytes: Buffer.byteLength(CHILD_REPLY_TEXT, "utf8"),
						truncated: false,
						errorKind: undefined,
					},
				],
				sameChild: true,
				durationOk: [true],
				leaks: false,
				unfrozen: 0,
			});
		}));

	it("a notebook write and readonly guard decisions reach the real bus with the parent session and no page, body or command text", async (t) =>
		withRealHost(t, async (host) => {
			await host.script(
				[
					{ name: "notebook_write", arguments: { name: "SENTINEL-PAGE-E2E", content: "SENTINEL-BODY-E2E é\n" } },
					{ text: "saved", inputTokens: 1000 },
				],
				1,
			);
			await host.command("/readonly");
			await host.script(
				[
					{ name: "bash", arguments: { command: "ls SENTINEL-CMD-E2E" } },
					{ name: "write", arguments: { path: "SENTINEL-PATH-E2E", content: "x" } },
					{ text: "done", inputTokens: 1000 },
				],
				1,
			);
			const { sessionId } = await host.client.getState();
			const records = host.observedEvents();
			const pick = (payload: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.map((key) => [key, payload[key]]));
			const writes = payloadsOn(records, "schematic:notebook").filter((payload) => payload.op === "write");
			const readonly = payloadsOn(records, "schematic:readonly");
			const guards = payloadsOn(records, "schematic:readonly_guard");
			const schematic = records.filter((record) => record.kind === "event" && record.channel.startsWith("schematic:"));
			// The backend the real pi process uses on this machine: bash is sandboxed where an OS sandbox works.
			const backend = canUseOsSandbox()
				? { enforcement: "os_sandbox", sandbox: process.platform === "darwin" ? "sandbox-exec" : "bwrap" }
				: { enforcement: "classifier_only" };
			expect({
				writes: writes.map((payload) =>
					pick(payload, ["sessionId", "origin", "spawnId", "outcome", "inputBytes", "storedBytes", "storedLines", "clipped", "overwrite"]),
				),
				readonly: readonly.map((payload) => pick(payload, ["sessionId", "source", "enabled", "previous"])),
				guards: guards.map((payload) => pick(payload, ["sessionId", "origin", "tool", "decision", "blockKind", "enforcement", "sandbox"])),
				leaks: JSON.stringify(schematic).includes("SENTINEL"),
				unfrozen: schematic.filter((record) => record.kind === "event" && !record.deepFrozen).length,
			}).toStrictEqual({
				writes: [
					{
						sessionId,
						origin: "parent",
						spawnId: null,
						outcome: "stored",
						inputBytes: Buffer.byteLength("SENTINEL-BODY-E2E é\n", "utf8"),
						storedBytes: Buffer.byteLength("SENTINEL-BODY-E2E é\n", "utf8"),
						storedLines: 1,
						clipped: false,
						overwrite: false,
					},
				],
				readonly: [{ sessionId, source: "command", enabled: true, previous: false }],
				guards: [
					{
						sessionId,
						origin: "parent",
						tool: "bash",
						decision: backend.enforcement === "os_sandbox" ? "sandbox" : "allow",
						blockKind: undefined,
						enforcement: backend.enforcement,
						sandbox: backend.sandbox,
					},
					{ sessionId, origin: "parent", tool: "write", decision: "block", blockKind: "tool", enforcement: backend.enforcement, sandbox: backend.sandbox },
				],
				leaks: false,
				unfrozen: 0,
			});
		}));

	it("every schematic:* payload the observer receives during a session start is deeply frozen", async (t) =>
		withRealHost(t, (host) => {
			const events = host.observedEvents().filter((record) => record.kind === "event" && record.channel.startsWith("schematic:"));
			expect(events.filter((record) => record.kind === "event" && !record.deepFrozen)).toStrictEqual([]);
		}));
});
