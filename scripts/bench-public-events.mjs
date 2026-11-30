// No-listener overhead of public events (issue #119), measured, not gated.
//
// Runs representative handoff, spawn and notebook operations through the real registered tools of
// a pi-schematic source tree, with no `pi.events` listener, in three variants:
//
//   baseline  the pre-feature tree (BENCH_BASELINE_DIR, e.g. a `git worktree` of c769fdb); omitted when unset
//   no-op     this tree with no bus bound to the extension state: `emitPublic` returns before the
//             copy/freeze/emit step (facts are still captured at their decision points)
//   events    this tree as shipped, emitting on a bus with no listener
//
// Each sample times `iterations` operations; samples alternate between variants so drift spreads
// evenly. The report gives the median and interquartile range per operation (microseconds per
// operation) and the median differences, absolute and relative. It sets no pass threshold: a
// noise-aware budget must be agreed before any number here becomes a gate (issue #119).
//
//   node --import ./register-loader.mjs scripts/bench-public-events.mjs [--samples 30] [--iterations 200] [--json out.json]
//
// It runs no network, writes nothing outside the OS temp dir, and is not part of any test run.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { repoRootFromScript } from "./compat-process.mjs";

const ROOT = repoRootFromScript(import.meta.url);

function argValue(name, fallback) {
	const index = process.argv.indexOf(name);
	return index === -1 ? fallback : process.argv[index + 1];
}

const SAMPLES = Number(argValue("--samples", "30"));
const ITERATIONS = Number(argValue("--iterations", "200"));
const JSON_OUT = argValue("--json", undefined);

/** A minimal ExtensionAPI: the members the measured tools use, recording registrations. */
function createApi(bus) {
	const tools = new Map();
	const handlers = new Map();
	return {
		tools,
		handlers,
		api: {
			events: bus,
			registerTool: (tool) => tools.set(tool.name, tool),
			on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
			appendEntry: () => undefined,
			sendMessage: () => undefined,
			getActiveTools: () => ["read", "bash"],
			getAllTools: () => [],
			setActiveTools: () => undefined,
			getThinkingLevel: () => "off",
			getFlag: () => undefined,
		},
	};
}

function createContext(sessionManager, model, modelRegistry) {
	return {
		cwd: process.cwd(),
		hasUI: false,
		mode: "print",
		ui: { notify: () => undefined, setStatus: () => undefined, setWidget: () => undefined },
		sessionManager,
		model,
		modelRegistry,
		getContextUsage: () => ({ tokens: 60_000, percent: 30, contextWindow: 200_000 }),
		isIdle: () => true,
		hasPendingMessages: () => false,
		abort: () => undefined,
	};
}

/** Load one source tree and build its measured operations. */
async function loadVariant(dir, disableEmission) {
	const url = (path) => pathToFileURL(join(dir, path)).href;
	const [{ createState }, notebook, handoff, spawn, piAgent] = await Promise.all([
		import(url("state.ts")),
		import(url("notebook/tools.ts")),
		import(url("handoff/tool.ts")),
		import(url("spawn/index.ts")),
		import("@earendil-works/pi-coding-agent"),
	]);
	let events;
	try {
		events = await import(url("events.ts"));
	} catch {
		events = undefined;
	}
	const bus = piAgent.createEventBus();
	const { api, tools } = createApi(bus);
	const listen = (listener) => {
		for (const channel of ["schematic:notebook", "schematic:handoff", "schematic:spawn_end", "schematic:spawn_attempt_start"]) {
			bus.on(channel, (data) => listener(channel, data));
		}
	};
	const state = createState();
	if (!disableEmission) {
		events?.bindPublicEvents(state, bus);
	}
	notebook.registerNotebookTools(api, state);
	handoff.registerHandoffTool(api, state);
	const model = {
		provider: "bench",
		id: "bench-model",
		api: "bench",
		name: "bench",
		baseUrl: "http://localhost.invalid",
		input: ["text"],
		reasoning: false,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 1024,
	};
	const childMessages = [
		{
			role: "assistant",
			content: [{ type: "text", text: "child reply" }],
			stopReason: "stop",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			timestamp: 0,
			api: "bench",
			provider: "bench",
			model: "bench-model",
		},
	];
	const factory = () =>
		Promise.resolve({
			session: {
				messages: childMessages,
				thinkingLevel: "off",
				sessionId: "bench-child",
				prompt: () => Promise.resolve(),
				abort: () => Promise.resolve(),
				dispose: () => undefined,
				subscribe: () => () => undefined,
				sessionManager: { getEntries: () => [] },
			},
			extensionsResult: { extensions: [], errors: [], runtime: piAgent.createExtensionRuntime() },
		});
	spawn.registerSpawnTool(api, state, factory);
	const modelRegistry = { find: () => model, hasConfiguredAuth: () => true, getAvailable: () => [model], getAll: () => [model] };
	const sessionManager = piAgent.SessionManager.inMemory(process.cwd());
	const ctx = createContext(sessionManager, model, modelRegistry);
	const call = (name, id, params) => tools.get(name).execute(id, params, undefined, undefined, ctx);
	let n = 0;
	return {
		state,
		listen,
		call,
		operations: {
			notebook_write: () => call("notebook_write", `w${++n}`, { name: `page-${n % 8}`, content: "alpha\nbeta\ngamma" }),
			notebook_read: () => call("notebook_read", `r${++n}`, { name: "page-1" }),
			// Validation and staging (usage 30%, eligible); the staged handoff is then dropped so the
			// next call stages again (no turn_end settlement is measured).
			"handoff (stage)": async () => {
				const result = await call("handoff", `h${++n}`, { nextInstruction: "continue" });
				if (state.stagedHandoff === null) {
					throw new Error("the handoff did not stage");
				}
				state.stagedHandoff = null;
				return result;
			},
			"spawn (scripted child)": () => call("spawn", `s${++n}`, { prompt: "do the task" }),
		},
	};
}

function quantile(sorted, q) {
	const position = (sorted.length - 1) * q;
	const low = Math.floor(position);
	const high = Math.ceil(position);
	return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
}

function summarize(samples) {
	const sorted = [...samples].sort((a, b) => a - b);
	return { median: quantile(sorted, 0.5), q1: quantile(sorted, 0.25), q3: quantile(sorted, 0.75) };
}

async function main() {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-schematic-bench-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		const variants = {};
		const baselineDir = process.env.BENCH_BASELINE_DIR;
		if (baselineDir) {
			variants.baseline = await loadVariant(resolve(baselineDir), false);
		}
		variants["no-op"] = await loadVariant(ROOT, true);
		variants.events = await loadVariant(ROOT, false);
		const operations = Object.keys(variants.events.operations);
		// Every measured operation must succeed in every variant: a throw would time an error path.
		for (const [name, variant] of Object.entries(variants)) {
			for (const operation of operations) {
				const result = await variant.operations[operation]();
				if (result?.isError === true) {
					throw new Error(`${name} ${operation} returned an error result`);
				}
			}
		}
		const results = {};
		for (const operation of operations) {
			const samples = Object.fromEntries(Object.keys(variants).map((name) => [name, []]));
			// Warm-up: JIT and module-level caches.
			for (const variant of Object.values(variants)) {
				for (let i = 0; i < ITERATIONS; i++) {
					await variant.operations[operation]();
				}
			}
			for (let sample = 0; sample < SAMPLES; sample++) {
				const order = Object.keys(variants);
				if (sample % 2 === 1) {
					order.reverse();
				}
				for (const name of order) {
					const variant = variants[name];
					const start = performance.now();
					for (let i = 0; i < ITERATIONS; i++) {
						await variant.operations[operation]();
					}
					samples[name].push(((performance.now() - start) * 1000) / ITERATIONS);
				}
			}
			results[operation] = Object.fromEntries(Object.entries(samples).map(([name, values]) => [name, summarize(values)]));
		}
		const lines = [`pi-events no-listener overhead (${SAMPLES} samples x ${ITERATIONS} operations, µs/operation, median [IQR]); node ${process.version}`];
		for (const [operation, byVariant] of Object.entries(results)) {
			lines.push(`  ${operation}`);
			for (const [name, { median, q1, q3 }] of Object.entries(byVariant)) {
				lines.push(`    ${name.padEnd(9)} ${median.toFixed(2)} [${q1.toFixed(2)}–${q3.toFixed(2)}]`);
			}
			const events = byVariant.events.median;
			for (const reference of ["no-op", "baseline"]) {
				if (byVariant[reference] !== undefined) {
					const delta = events - byVariant[reference].median;
					lines.push(
						`    events − ${reference}: ${delta >= 0 ? "+" : ""}${delta.toFixed(2)} µs (${((delta / byVariant[reference].median) * 100).toFixed(1)}%)`,
					);
				}
			}
		}
		// Payload size does not grow with user-content length: one write, read, handoff and spawn
		// with 16-byte and 40 000-byte content, recording the JSON size of every payload.
		const sizes = { small: 0, large: 0 };
		let current = "small";
		const probe = await loadVariant(ROOT, false);
		probe.listen((_channel, data) => {
			sizes[current] = Math.max(sizes[current], JSON.stringify(data).length);
		});
		for (const [label, length] of [
			["small", 16],
			["large", 40_000],
		]) {
			current = label;
			const text = "x".repeat(length);
			await probe.call("notebook_write", `size-w-${label}`, { name: "size-page", content: text });
			await probe.call("notebook_read", `size-r-${label}`, { name: "size-page" });
			await probe.call("handoff", `size-h-${label}`, { nextInstruction: text, context: text });
			probe.state.stagedHandoff = null;
			await probe.call("spawn", `size-s-${label}`, { prompt: text });
		}
		lines.push(`Largest payload JSON: ${sizes.small} chars with 16-byte content, ${sizes.large} chars with 40000-byte content (digits of byte counts only).`);
		lines.push("No pass threshold: a noise-aware budget must be agreed before these numbers gate anything.");
		process.stdout.write(lines.join("\n") + "\n");
		if (JSON_OUT !== undefined) {
			const { writeFileSync } = await import("node:fs");
			writeFileSync(JSON_OUT, JSON.stringify({ samples: SAMPLES, iterations: ITERATIONS, node: process.version, results }, null, 2) + "\n");
		}
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
}

await main();
