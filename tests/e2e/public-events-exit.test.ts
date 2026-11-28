/**
 * Best effort at process exit (BEST-EXIT in contracts/pi-events/v1/coverage.json;
 * docs/contracts/pi-events-v1.md section 6): a separate pi subprocess is killed (SIGKILL, so no
 * shutdown handler runs) while a required-handoff request is pending and a spawned child is live. The ordinary observer extension's log, appended
 * synchronously per delivery, is what a consumer saw before the exit. Its starts have no
 * terminal, which the contract permits, and nothing claims a success that did not happen. The
 * same oracle as the conformance corpus checks the trace (strict schemas, `terminals:
 * "atMostOne"`, privacy), and the consumer reconciliation rule of the contract (close every
 * lifecycle still open as abandoned with unknown cause) leaves exactly those two starts open.
 */

import { describe, expect, it } from "vitest";
import { evaluateTrace } from "../conformance/oracle.js";
import type { EventRecord } from "../conformance/protocol.js";
import { snapshot } from "../conformance/payload-probes.js";
import { REAL_HOST_TEST_TIMEOUT_MS, withRealHost } from "./real-host.js";
import { CHILD_EXIT_PROCESS_MARKER, isJsonObject } from "./real-host-protocol.js";

/** A lifecycle start and its terminals, by key, as a consumer reconciles them (contract section 6). */
const LIFECYCLES = [
	{ channel: "schematic:handoff", key: "handoffId", start: ["staged"], terminal: ["completed", "failed", "abandoned"], field: "phase" },
	{
		channel: "schematic:handoff_request",
		key: "requestId",
		start: ["requested", "promoted"],
		terminal: ["fulfilled", "cancelled", "cleared"],
		field: "action",
	},
	{ channel: "schematic:spawn_attempt_start", key: "spawnId", start: null, terminal: [], field: null },
	{ channel: "schematic:spawn_end", key: "spawnId", start: [], terminal: null, field: null },
] as const;

describe("public events at process exit", { timeout: REAL_HOST_TEST_TIMEOUT_MS }, () => {
	it("a pi process killed with a pending request and a live child leaves those starts unmatched and invents no terminal or success", async (t) =>
		withRealHost(t, async (host) => {
			await host.arm([{ name: "spawn", arguments: { prompt: `SENTINEL-EXIT-PROMPT ${CHILD_EXIT_PROCESS_MARKER}` } }]);
			// /handoff opens the request and starts a run; its first model call spawns the child, whose
			// own model call kills the pi process while the child is live.
			await host.command("/handoff SENTINEL-EXIT-DIRECTION");
			const exit = await host.waitForProcessExit(REAL_HOST_TEST_TIMEOUT_MS / 4);
			expect(exit, "the process was killed, not stopped").toMatch(/signal=SIGKILL|code=137|exited/);

			const events: EventRecord[] = host
				.observedEvents()
				.flatMap((record) => (record.kind === "event" && record.channel.startsWith("schematic:") ? [record] : []))
				.map((record, index) => ({ seq: index + 1, channel: record.channel, payload: snapshot(record.payload) }));
			const failures = evaluateTrace(
				{
					schema: true,
					terminals: "atMostOne",
					forbidPayloadText: ["SENTINEL"],
					trace: [
						{ channel: "schematic:handoff_request", payload: { $partial: { action: "requested", requestId: { $var: "R" }, source: "command" } } },
						{ channel: "schematic:spawn_attempt_start", payload: { $partial: { spawnId: { $var: "S" }, attempt: 1 } } },
					],
					absent: [
						"event(schematic:spawn_end)",
						"event(schematic:handoff_request,fulfilled)",
						"event(schematic:handoff_request,cancelled)",
						"event(schematic:handoff_request,cleared)",
						"event(schematic:handoff,staged)",
						"event(schematic:handoff,completed)",
					],
				},
				{ events, observations: {} },
			);
			expect(failures).toStrictEqual([]);

			// Consumer reconciliation: open lifecycles by key; whatever is still open at exit is abandoned (unknown cause).
			const open = new Map<string, string>();
			for (const { channel, payload } of events) {
				if (!isJsonObject(payload)) {
					continue;
				}
				for (const lifecycle of LIFECYCLES) {
					if (lifecycle.channel !== channel) {
						continue;
					}
					const value = lifecycle.field === null ? null : payload[lifecycle.field];
					const id = payload[lifecycle.key];
					const key = `${lifecycle.key}:${typeof id === "string" ? id : JSON.stringify(id)}`;
					const isStart = lifecycle.start === null || (typeof value === "string" && (lifecycle.start as readonly string[]).includes(value));
					const isTerminal = lifecycle.terminal === null || (typeof value === "string" && (lifecycle.terminal as readonly string[]).includes(value));
					if (isStart) {
						open.set(key, channel);
					} else if (isTerminal) {
						open.delete(key);
					}
				}
			}
			expect([...open.values()].sort(), "the lifecycles a consumer closes as abandoned at exit").toStrictEqual([
				"schematic:handoff_request",
				"schematic:spawn_attempt_start",
			]);
		}));
});
