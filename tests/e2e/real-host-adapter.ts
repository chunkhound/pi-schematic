// The real-host adapter of the pi-events/v1 conformance runner: the same portable fixtures and
// oracle as the deterministic lane (tests/conformance), driven against the real pi CLI over RPC.
// schematic, the scripted probe and an ordinary observer extension (real-host-events-observer.ts)
// run inside the pi process; the observer's first listener on each channel is the transport
// recorder, and the fixture's observer behaviors follow it on the real `pi.events` bus. Events and
// evidence are read from the observer's log, observations from pi's RPC state. The adapter never
// decides pass or fail and never manufactures events.
//
// One observer mode runs on one fresh pi process. Launch-time setup (`setFlag`, `modelGroupsHost`,
// `frontmatterHost`) must come before `sessionStart`, which launches pi (its session start is the
// process start). Actions are listed in contracts/pi-events/v1/adapter-protocol.md "Real-host lane".

import { canUseOsSandbox } from "../../os-sandbox.js";
import { branchEntryView, snapshot } from "../conformance/payload-probes.js";
import type { Adapter, EmissionEvidence, EventRecord, Given, Json, ObserverMode, Step, Trace } from "../conformance/protocol.js";
import { REAL_HOST_ACTIONS } from "../conformance/real-host-actions.js";
import { messageText, RealHost, type RealHostOptions } from "./real-host.js";
import { HANDOFF_SUCCESSOR_CUSTOM_TYPE } from "../../handoff/format.js";
import {
	EVENTS_COMMAND,
	isJsonObject,
	PROBE_COMMAND,
	parseScriptedStep,
	type ObservedEventRecord,
	type ObserverBehaviorSpec,
	type ScriptedStep,
} from "./real-host-protocol.js";

/** The OS sandbox this machine really has, as the conformance capability names it; the pi process probes the same machine. */
function machineSandboxCapability(): string {
	if (!canUseOsSandbox()) {
		return "os-sandbox-none";
	}
	return process.platform === "darwin" ? "os-sandbox-sandbox-exec" : "os-sandbox-bwrap";
}

const REAL_HOST_CAPABILITIES = ["real-host", "branch-persistence", "in-process-evidence", "observer-behaviors"] as const;

/** `boundaryFault` drops, as the probe's later-extension controls do them at the next handoff cut's turn_end. */
const BOUNDARY_FAULTS: Record<string, string> = {
	boundary: PROBE_COMMAND.dropNextCut,
	successor: PROBE_COMMAND.dropNextSuccessor,
	notebook: PROBE_COMMAND.dropNotebookRewriteAtNextCut,
	laterCompaction: PROBE_COMMAND.compactAfterNextCut,
};

/** Launch-time setup actions; they must precede `sessionStart`. */
const SETUP_ACTIONS = new Set<string>(["setFlag", "modelGroupsHost", "frontmatterHost"]);

function fail(step: Step, reason: string): never {
	throw new Error(`${step.act}: ${reason}`);
}

function stringArg(step: Step, name: string): string {
	const value = step[name];
	return typeof value === "string" ? value : fail(step, `argument ${name} must be a string`);
}

function runsArg(step: Step, fallback: number): number {
	const value = step.runs ?? fallback;
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fail(step, "runs must be a nonnegative integer");
}

function scriptArg(step: Step): ScriptedStep[] | null {
	const value = step.script;
	if (value === undefined) {
		return null;
	}
	if (!Array.isArray(value)) {
		return fail(step, "script must be an array of scripted steps");
	}
	return value.map((item, index) => parseScriptedStep(item, (reason) => fail(step, `script[${String(index)}]: ${reason}`)));
}

/** Steps that may claim a barrier phase (a step that starts runs), plus the close. */
export function realHostBarrierPhases(steps: readonly Step[]): number {
	return steps.filter((step) => step.act === "command" || step.act === "prompt").length + 1;
}

class PiRealHostAdapter implements Adapter {
	readonly capabilities: readonly string[] = [...REAL_HOST_CAPABILITIES, machineSandboxCapability()];
	readonly actions: readonly string[] = REAL_HOST_ACTIONS;
	private given: Given = {};
	private readonly options: Required<Pick<RealHostOptions, "args" | "promptTemplates" | "agentFiles">> & RealHostOptions = {
		args: [],
		promptTemplates: {},
		agentFiles: {},
	};
	private host: RealHost | undefined;
	private replacements = 0;
	private readonly observations: Record<string, Json> = {};

	open(given: Given, mode: ObserverMode): Promise<void> {
		if ((mode.faults ?? []).length > 0) {
			return Promise.reject(new Error(`The real-host adapter supports no mode faults (${mode.name})`));
		}
		this.given = given;
		const observers: ObserverBehaviorSpec[] = mode.observers.map((spec) => (spec.targets === undefined ? { behavior: spec.behavior } : { ...spec }));
		this.options.observers = observers;
		this.options.allowObserverListenerErrors = observers.some((spec) => spec.behavior === "thrower");
		if (given.sessionId !== undefined) {
			this.options.args.push("--session-id", given.sessionId);
		}
		return Promise.resolve();
	}

	constructor(barrierPhases: number) {
		this.options.barrierPhases = barrierPhases;
	}

	async act(step: Step): Promise<void> {
		if (SETUP_ACTIONS.has(step.act)) {
			if (this.host !== undefined) {
				fail(step, "launch-time setup must precede sessionStart");
			}
			this.setup(step);
			return;
		}
		const host = await this.requireHost(step);
		switch (step.act) {
			case "sessionStart":
				break;
			case "command": {
				const name = stringArg(step, "name");
				const args = typeof step.args === "string" && step.args !== "" ? ` ${step.args}` : "";
				const runs = runsArg(step, 0);
				const key = typeof step.as === "string" ? step.as : `command.${name}`;
				const script = scriptArg(step);
				if (script !== null) {
					await host.arm(script);
				}
				if (runs > 0) {
					// A failed step (wrong run count, an extension error) is an adapter failure, not an outcome.
					await host.send(`/${name}${args}`, runs);
					this.observations[key] = { ok: true, value: null };
					break;
				}
				try {
					await host.command(`/${name}${args}`);
					this.observations[key] = { ok: true, value: null };
				} catch (error) {
					this.observations[key] = { ok: false, error: error instanceof Error ? error.message : String(error) };
				}
				break;
			}
			case "prompt": {
				const script = scriptArg(step);
				if (script !== null) {
					await host.arm(script);
				}
				await host.send(typeof step.text === "string" ? step.text : "go", runsArg(step, 1));
				break;
			}
			case "newSession": {
				const id = this.given.newSessionIds?.[this.replacements++];
				await host.command(`/${PROBE_COMMAND.newSession}${id === undefined ? "" : ` ${id}`}`);
				break;
			}
			case "boundaryFault": {
				const drop = stringArg(step, "drop");
				const command = Object.hasOwn(BOUNDARY_FAULTS, drop) ? BOUNDARY_FAULTS[drop] : fail(step, `unknown drop ${drop}`);
				await host.command(`/${command}`);
				break;
			}
			default:
				fail(step, "the real-host adapter has no such action");
		}
		await host.command(`/${EVENTS_COMMAND.stepEnd}`);
	}

	private setup(step: Step): void {
		switch (step.act) {
			case "setFlag":
				if (step.name !== "readonly" || step.value !== true) {
					fail(step, "the real host supports only the readonly flag set to true (--readonly)");
				}
				this.options.args.push("--readonly");
				return;
			case "modelGroupsHost": {
				const extra = Object.keys(step).filter((key) => key !== "act" && key !== "global");
				if (extra.length > 0) {
					fail(step, `the real host supports only a global config, not ${extra.join(", ")}`);
				}
				const global = step.global;
				this.options.agentFiles["pi-schematic/model-groups.json"] = typeof global === "string" ? global : JSON.stringify({ version: 2, groups: global });
				return;
			}
			case "frontmatterHost": {
				const files = Array.isArray(step.files) ? step.files : fail(step, "files must be an array");
				for (const file of files) {
					if (file === null || typeof file !== "object" || Array.isArray(file) || file.kind !== "prompt") {
						fail(step, "the real host loads prompt templates only (kind prompt)");
					}
					const { name, frontmatter } = file;
					if (typeof name !== "string" || typeof frontmatter !== "string") {
						fail(step, "each file needs a string name and frontmatter");
					}
					this.options.promptTemplates[name] = `---\n${frontmatter}\n---\nbody\n`;
				}
				return;
			}
		}
	}

	private async requireHost(step: Step): Promise<RealHost> {
		if (this.host === undefined) {
			if (step.act !== "sessionStart" || (step.reason !== undefined && step.reason !== "startup")) {
				fail(step, "the real host starts with sessionStart (reason startup) before any other action");
			}
			this.host = await RealHost.start(this.options);
		}
		return this.host;
	}

	async observe(): Promise<Trace> {
		const host = this.host;
		if (host === undefined) {
			return { events: [], observations: { ...this.observations } };
		}
		await host.command(`/${EVENTS_COMMAND.release}`);
		const records = host.observedEvents();
		const { entries } = await host.entries();
		const { sessionId } = await host.client.getState();
		const toolResults: Record<string, Json> = {};
		for (const entry of entries) {
			if (entry.type === "message" && entry.message.role === "toolResult") {
				toolResults[`tool.${entry.message.toolCallId}`] = { isError: entry.message.isError, text: messageText(entry.message.content) };
			}
		}
		const { events, evidence, deliveries } = traceOf(records);
		const handoffIdsOf = (customType: string | null) =>
			entries.flatMap((entry) => {
				const matches = customType === null ? entry.type === "compaction" : entry.type === "custom_message" && entry.customType === customType;
				const details: unknown = matches && (entry.type === "compaction" || entry.type === "custom_message") ? entry.details : undefined;
				return isJsonObject(details) && typeof details.handoffId === "string" ? [details.handoffId] : [];
			});
		return {
			events,
			evidence,
			observations: {
				...this.observations,
				...deliveries,
				"host.cuts": handoffIdsOf(null),
				"host.successors": handoffIdsOf(HANDOFF_SUCCESSOR_CUSTOM_TYPE),
				...toolResults,
				"host.branch": snapshot(entries.map(branchEntryView)),
				"host.notifications": snapshot(host.notifications.map(({ message, notifyType }) => ({ message, type: notifyType }))),
				"host.sessionId": sessionId,
			},
		};
	}

	async close(): Promise<void> {
		const host = this.host;
		this.host = undefined;
		await host?.close();
	}
}

/** The schematic:* deliveries the transport recorder logged, renumbered 1..n, with their evidence. */
function traceOf(records: ObservedEventRecord[]): { events: EventRecord[]; evidence: EmissionEvidence[]; deliveries: Record<string, Json> } {
	const deliveries: Record<string, Json> = {};
	const renumber = new Map<number, number>();
	const events: EventRecord[] = [];
	for (const record of records) {
		if (record.kind === "event" && record.channel.startsWith("schematic:")) {
			renumber.set(record.seq, events.length + 1);
			events.push({ seq: events.length + 1, channel: record.channel, payload: snapshot(record.payload) });
		}
	}
	const evidence = new Map<number, EmissionEvidence>();
	const at = (seq: number): EmissionEvidence | undefined => {
		const own = renumber.get(seq);
		return own === undefined ? undefined : evidence.get(own);
	};
	for (const record of records) {
		if (record.kind === "evidence") {
			const own = renumber.get(record.seq);
			if (own !== undefined) {
				deliveries[`delivery.${String(own)}.branch`] = snapshot(record.branch);
				evidence.set(own, {
					seq: own,
					identity: record.identity,
					unfrozenPaths: record.unfrozenPaths,
					listenerViews: {},
					mutations: [],
					retainedAtEnd: {},
					gatedPendingAtStepEnd: 0,
					gatedInvoked: 0,
				});
			}
			continue;
		}
		const item = "seq" in record ? at(record.seq) : undefined;
		switch (record.kind) {
			case "view":
				if (item !== undefined) {
					item.listenerViews[String(record.observer)] = snapshot(record.view);
				}
				break;
			case "mutation":
				item?.mutations.push({ observer: record.observer, path: record.path, accepted: record.accepted });
				break;
			case "retained":
				if (item !== undefined) {
					item.retainedAtEnd[String(record.observer)] = snapshot(record.view);
				}
				break;
			case "gated":
				if (item !== undefined) {
					item.gatedInvoked++;
				}
				break;
			case "stepEnd":
				for (const [seq, pending] of Object.entries(record.pending)) {
					const target = at(Number(seq));
					if (target !== undefined) {
						target.gatedPendingAtStepEnd = pending;
					}
				}
				break;
			case "subscribed":
			case "event":
				break;
		}
	}
	return { events, evidence: [...evidence.values()], deliveries };
}

/** A real-host adapter whose pi process may use `barrierPhases` barrier phases (see `realHostBarrierPhases`). */
export function createPiRealHostAdapter(barrierPhases: number): Adapter {
	return new PiRealHostAdapter(barrierPhases);
}
