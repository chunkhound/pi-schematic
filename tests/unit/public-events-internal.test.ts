/**
 * The internal reaction seam (events.ts `onSchematicFact`, issue #119): in-process reactions see
 * every fact at the same emission point as the public bus, before it, with the same frozen
 * payload, without depending on a bound bus, and in isolation from the bus and the caller.
 */

import { expect, test } from "vitest";
import { bindPublicEvents, emitPublic, onSchematicFact } from "../../events.js";
import { createNotebookToolDefinitions } from "../../notebook/tools.js";
import { createState } from "../../state.js";
import { createToolContext } from "./helpers.js";
import { createTestHost } from "./test-host.js";

const READ = { sessionId: "s", op: "read", origin: "parent", spawnId: null, found: true, bytes: 3, readClipped: false, pageCount: 1, epoch: 1 } as const;
const INDEX = { sessionId: "s", op: "index", origin: "parent", spawnId: null, pageCount: 1, epoch: 1 } as const;

test("internal listeners get the bus's exact payloads, in emission order, before the bus", () => {
	const owner = {};
	const order: string[] = [];
	const internal: [string, unknown][] = [];
	const bus: [string, unknown][] = [];
	bindPublicEvents(owner, {
		emit: (channel, data) => {
			order.push("bus");
			bus.push([channel, data]);
		},
	});
	onSchematicFact(owner, (channel, payload) => {
		order.push("internal");
		internal.push([channel, payload]);
	});
	emitPublic(owner, "schematic:notebook", READ);
	emitPublic(owner, "schematic:notebook", INDEX);
	expect(order).toStrictEqual(["internal", "bus", "internal", "bus"]);
	expect(
		internal.map(([channel, payload], index) => [channel === bus[index][0], payload === bus[index][1], Object.isFrozen(payload)]),
		"same channel, the same frozen object (not a copy)",
	).toStrictEqual([
		[true, true, true],
		[true, true, true],
	]);
	expect(internal.map(([, payload]) => payload)).toMatchObject([
		{ v: 1, ...READ },
		{ v: 1, ...INDEX },
	]);
});

test("internal listeners fire with no bus bound, and stop after unsubscribing", () => {
	const owner = {};
	const seen: unknown[] = [];
	const unsubscribe = onSchematicFact(owner, (_channel, payload) => {
		seen.push(payload);
	});
	emitPublic(owner, "schematic:notebook", READ);
	unsubscribe();
	emitPublic(owner, "schematic:notebook", READ);
	expect(seen).toHaveLength(1);
	expect(seen[0]).toMatchObject({ v: 1, ...READ });
});

test("a throwing internal listener affects neither other listeners, the bus nor the caller", () => {
	const owner = {};
	const later: unknown[] = [];
	const bus: unknown[] = [];
	bindPublicEvents(owner, {
		emit: (_channel, data) => {
			bus.push(data);
		},
	});
	onSchematicFact(owner, () => {
		throw new Error("internal reaction failed");
	});
	onSchematicFact(owner, (_channel, payload) => {
		later.push(payload);
	});
	expect(() => {
		emitPublic(owner, "schematic:notebook", READ);
	}).not.toThrow();
	expect(later).toHaveLength(1);
	expect(bus).toStrictEqual(later);
});

test("a throwing internal listener leaves a real operation's result, state and bus delivery unchanged", async () => {
	async function run(withThrowingListener: boolean): Promise<{ details: unknown; page: string | undefined; channels: string[] }> {
		const pi = await createTestHost();
		const state = createState();
		const channels: string[] = [];
		bindPublicEvents(state, {
			emit: (channel) => {
				channels.push(channel);
			},
		});
		if (withThrowingListener) {
			onSchematicFact(state, () => {
				throw new Error("internal reaction failed");
			});
		}
		const [notebookWrite] = createNotebookToolDefinitions(pi, state);
		const result = await notebookWrite.execute("1", { name: "page", content: "body" }, undefined, undefined, createToolContext());
		return { details: result.details, page: state.notebookPages.get("page"), channels };
	}
	const baseline = await run(false);
	expect(baseline.channels).toStrictEqual(["schematic:notebook"]);
	expect(await run(true)).toStrictEqual(baseline);
});
