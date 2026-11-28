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
import { cutHandoffId, isJsonObject, OBSERVED_EVENT_CHANNELS, PROBE_COMMAND, PROBE_PING_CHANNEL, type ObservedEventRecord } from "./real-host-protocol.js";
import { HANDOFF_SUCCESSOR_CUSTOM_TYPE } from "../../handoff/format.js";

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
			// Any schematic facts delivered earlier (session start) precede the pings in delivery order.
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
});
