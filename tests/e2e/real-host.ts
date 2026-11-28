/**
 * real-host.ts — Harness that runs pi-schematic inside the real pi CLI in RPC
 * mode, driven through `RpcClient`, with the scripted probe provider from
 * `real-host-probe.ts`.
 *
 * Every helper that starts a run or navigates the tree is a step: it returns only
 * once `/e2e-barrier` reports no outstanding work (CONTRIBUTING.md `## Tests` names
 * the work it waits for), so tests never issue a non-command prompt while work is
 * outstanding. A step fails unless it started exactly the runs its caller expected.
 * A step that has counted fewer runs than it expects barriers again — a run a
 * command handler starts (schematic's /handoff) is first visible to the probe at
 * its "input" event — within one barrier's budget. `close()` fails on any
 * run that started outside every step.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RpcClient, type RpcClientOptions, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { asPromise } from "../../as-promise.js";
import { piManifestPath } from "../../pi-packages.mjs";
import {
	isJsonObject,
	parseBarrierReport,
	parseProbeRecord,
	EVENTS_LOG_ENV_VAR,
	EVENTS_OBSERVERS_ENV_VAR,
	parseObservedEventRecord,
	PROBE_BARRIER_STATUS_KEY,
	PROBE_COMMAND,
	PROBE_LOG_ENV_VAR,
	PROBE_MODEL_ID,
	PROBE_PING_CHANNEL,
	PROBE_PROVIDER,
	type BarrierReport,
	type ObservedEventRecord,
	type ObserverBehaviorSpec,
	type ProbeRecord,
	type ScriptedStep,
} from "./real-host-protocol.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const SCHEMATIC_ENTRY = resolve(HERE, "..", "..", "index.ts");
const PROBE_ENTRY = resolve(HERE, "real-host-probe.ts");
const CHILD_PROBE_ENTRY = resolve(HERE, "real-host-child-probe.ts");
const EVENTS_OBSERVER_ENTRY = resolve(HERE, "real-host-events-observer.ts");
// The CLI is the file pi's manifest declares as `bin.pi`, the one the `pi` command runs.
const PI_MANIFEST: unknown = JSON.parse(readFileSync(piManifestPath, "utf8"));
const PI_BIN = isJsonObject(PI_MANIFEST) && isJsonObject(PI_MANIFEST.bin) ? PI_MANIFEST.bin.pi : undefined;
if (typeof PI_BIN !== "string") {
	throw new Error(`No string bin.pi in pi's manifest at ${piManifestPath}.`);
}
const CLI_PATH = resolve(dirname(piManifestPath), PI_BIN);
const REQUIRED_COMMANDS = ["handoff", "notebook", "readonly", PROBE_COMMAND.barrier];

/** Barrier waits one host may make, its `close()` included; a test that needs more fails. */
const REAL_HOST_MAX_BARRIERS_PER_TEST = 4;
/** How much longer than the probe's own deadline the harness waits for a barrier report. */
const BARRIER_REPORT_MARGIN_MS = 5_000;
/** Largest `timeout` Vitest can apply: it hands the value to `setTimeout`, and Node turns a delay above this into 1 ms. */
const MAX_TEST_TIMEOUT_MS = 2_147_483_647;

/**
 * Vitest timeout for a real-host test whose barriers each wait `waitMs`: every barrier
 * a host may make running to its harness deadline, plus a minute for start and commands,
 * so a slow test fails with the harness's message, not Vitest's. The timeout covers the test
 * body: start, commands and the barriers of its steps. The close runs afterwards in the finish
 * callback, bounded by its own waits; its barrier still claims one of the
 * REAL_HOST_MAX_BARRIERS_PER_TEST phases. A step that barriers again spends that same deadline
 * and can stretch its phase by one report backstop, which that minute absorbs.
 */
function testTimeoutFor(waitMs: number): number {
	return REAL_HOST_MAX_BARRIERS_PER_TEST * (waitMs + BARRIER_REPORT_MARGIN_MS) + 60_000;
}

function readTimeout(): number {
	const raw = process.env.E2E_REAL_HOST_TIMEOUT_MS;
	if (raw === undefined) {
		return 20_000;
	}
	const value = Number(raw);
	if (!Number.isInteger(value) || value <= 0) {
		throw new Error(`E2E_REAL_HOST_TIMEOUT_MS must be a positive integer, got: ${raw}`);
	}
	if (testTimeoutFor(value) > MAX_TEST_TIMEOUT_MS) {
		const max = Math.floor((MAX_TEST_TIMEOUT_MS - 60_000) / REAL_HOST_MAX_BARRIERS_PER_TEST) - BARRIER_REPORT_MARGIN_MS;
		throw new Error(
			`E2E_REAL_HOST_TIMEOUT_MS=${raw} makes the per-test timeout ${testTimeoutFor(value)} ms, ` +
				`above Vitest's limit of ${MAX_TEST_TIMEOUT_MS} ms; use at most ${max}`,
		);
	}
	return value;
}

/** How long one barrier waits for outstanding work before it fails. */
const REAL_HOST_TIMEOUT_MS = readTimeout();

export const REAL_HOST_TEST_TIMEOUT_MS = testTimeoutFor(REAL_HOST_TIMEOUT_MS);

/** Vitest timeout for a test that starts `hosts` hosts one after another, each allowed `phases` barrier phases (`RealHostOptions.barrierPhases`). */
export function realHostTestTimeoutFor(hosts: number, phases: number): number {
	return hosts * (phases * (REAL_HOST_TIMEOUT_MS + BARRIER_REPORT_MARGIN_MS) + 60_000);
}

/**
 * Deadline a step shares with every barrier round it makes: the budget of a single barrier before
 * the retry, the probe deadline plus the harness's backstop for its report.
 *
 * A round takes what is left of that deadline as its probe deadline, so the rounds together spend
 * one barrier's probe budget, and the harness waits the backstop on top of the last one. A step's
 * phase can therefore outlast its deadline by that backstop, which stays inside the minute
 * `testTimeoutFor` leaves for start and commands.
 */
const STEP_BUDGET_MS = REAL_HOST_TIMEOUT_MS + BARRIER_REPORT_MARGIN_MS;

export interface RpcEvent {
	type: string;
	[key: string]: unknown;
}
export interface Notification {
	message: string;
	notifyType: string | undefined;
}
export interface Status {
	statusKey: string;
	statusText: string | undefined;
}
export interface ToolResult {
	isError: boolean;
	text: string;
}

/** pi settings a test sets; each section is merged over the harness default for it. */
interface RealHostSettings {
	compaction?: Record<string, unknown>;
	retry?: Record<string, unknown>;
}

export interface RealHostOptions {
	settings?: RealHostSettings;
	/** Observer behaviors the public-event observer attaches after its transport recorder (see `EVENTS_OBSERVERS_ENV_VAR`). */
	observers?: ObserverBehaviorSpec[];
	/** Prompt templates by name: each is written to a file the CLI loads with `--prompt-template`. */
	promptTemplates?: Record<string, string>;
	/** Files written under pi's agent directory before start, by relative path (Model Groups config, for example). */
	agentFiles?: Record<string, string>;
	/** Further pi CLI arguments, such as `--readonly`. */
	args?: string[];
	/**
	 * Accept `extension_error` events that pi reports for a throwing `pi.events` listener of the
	 * observer extension (pi >= 1.6.0 reports them against the listener's extension; earlier pi
	 * printed them with console.error). Errors from schematic or any other source still fail.
	 */
	allowObserverListenerErrors?: boolean;
	/** Barrier phases this host may use, its close included (default REAL_HOST_MAX_BARRIERS_PER_TEST); size the test timeout with `realHostTestTimeoutFor`. */
	barrierPhases?: number;
}

function pathEnv(): Record<string, string> {
	const key = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH");
	if (key === undefined) {
		throw new Error("No PATH variable in the test environment");
	}
	const current = process.env[key];
	return { [key]: current !== undefined && current !== "" ? `${dirname(process.execPath)}${delimiter}${current}` : dirname(process.execPath) };
}

function requireString(event: RpcEvent, field: string): string {
	const value = event[field];
	if (typeof value !== "string") {
		throw new Error(`${event.type} field ${field} is not a string: ${JSON.stringify(event)}`);
	}
	return value;
}

/**
 * Runs started in `events`, which must begin with no run open. pi emits agent_start for each pass
 * inside a run (an automatic retry or continuation) but agent_settled once per run, so an
 * agent_start opens a run only when the previous one has settled.
 */
function countRuns(events: RpcEvent[]): number {
	let runs = 0;
	let open = false;
	for (const event of events) {
		if (event.type === "agent_start" && !open) {
			runs++;
			open = true;
		} else if (event.type === "agent_settled") {
			open = false;
		}
	}
	return runs;
}

/** An extension_error pi reports for a throwing `pi.events` listener of the observer extension. */
export function isObserverListenerError(event: RpcEvent): boolean {
	return (
		event.type === "extension_error" &&
		typeof event.extensionPath === "string" &&
		resolve(event.extensionPath) === EVENTS_OBSERVER_ENTRY &&
		typeof event.event === "string" &&
		(event.event.startsWith("events:schematic:") || event.event === `events:${PROBE_PING_CHANNEL}`) &&
		event.error === "real-host observer: thrower"
	);
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Run `body`; when it throws, run `cleanup` and rethrow the body's error. A cleanup
 * error never hides it: both are thrown together as an AggregateError.
 */
export async function cleanupOnFailure<T>(body: () => T | Promise<T>, cleanup: () => unknown): Promise<T> {
	try {
		return await body();
	} catch (failure) {
		try {
			await cleanup();
		} catch (cleanupError) {
			throw new AggregateError([failure, cleanupError], `${describeError(failure)}; cleanup also failed: ${describeError(cleanupError)}`);
		}
		throw failure;
	}
}

/** Run `body`, then `cleanup` whether or not it threw; see `cleanupOnFailure`. */
async function withCleanup<T>(body: () => Promise<T>, cleanup: () => unknown): Promise<T> {
	const result = await cleanupOnFailure(body, cleanup);
	await cleanup();
	return result;
}

/** Project `extension_ui_request` setStatus events; a cleared status has `statusText` undefined. */
export function projectStatuses(events: RpcEvent[]): Status[] {
	return events
		.filter((event) => event.type === "extension_ui_request" && event.method === "setStatus")
		.map((event) => ({
			statusKey: requireString(event, "statusKey"),
			statusText: event.statusText === undefined ? undefined : stripTerminalSequences(requireString(event, "statusText")),
		}));
}

/** Text of a message's content: string content as is, text blocks joined by newlines. */
export function messageText(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		throw new Error(`Unexpected message content: ${JSON.stringify(content)}`);
	}
	const blocks: unknown[] = content;
	return blocks
		.filter((block): block is { type: "text"; text: string } => isJsonObject(block) && block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
}

/** Tool results named `name` in an `entries()` snapshot, in session order. */
export function toolResults(entries: SessionEntry[], name: string): ToolResult[] {
	return entries.flatMap((entry) => {
		if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== name) {
			return [];
		}
		return [{ isError: entry.message.isError, text: messageText(entry.message.content) }];
	});
}

export class RealHost {
	readonly client: RpcClient;
	readonly events: RpcEvent[];
	readonly projectDir: string;
	private readonly root: string;
	private readonly logPath: string;
	private readonly eventsLogPath: string;
	private closing: Promise<void> | null = null;
	/** Barrier phases begun — one per step, one for `close()`; the rounds of a step share its phase. */
	private barrierPhases = 0;
	/** `/e2e-barrier` commands sent; every round reports under its own id. */
	private barrierRounds = 0;
	/** Runs counted inside step windows. */
	private stepRuns = 0;

	/** The pi process exited on its own (`waitForProcessExit`); the close then has no live process to barrier. */
	private exited = false;

	private readonly maxBarrierPhases: number;
	private readonly allowObserverListenerErrors: boolean;

	private constructor(root: string, logPath: string, eventsLogPath: string, client: RpcClient, events: RpcEvent[], options: RealHostOptions) {
		this.maxBarrierPhases = options.barrierPhases ?? REAL_HOST_MAX_BARRIERS_PER_TEST;
		this.allowObserverListenerErrors = options.allowObserverListenerErrors === true && options.observers?.some((spec) => spec.behavior === "thrower") === true;
		this.root = root;
		this.logPath = logPath;
		this.eventsLogPath = eventsLogPath;
		this.projectDir = join(root, "project");
		this.client = client;
		this.events = events;
	}

	static async start(options: RealHostOptions = {}): Promise<RealHost> {
		if (!existsSync(CLI_PATH)) {
			throw new Error(`pi CLI not found at ${CLI_PATH}`);
		}
		const root = mkdtempSync(join(os.tmpdir(), "pi-schematic-e2e-"));
		return cleanupOnFailure(
			async () => {
				const agentDir = join(root, "agent");
				const homeDir = join(root, "home");
				const projectDir = join(root, "project");
				const sessionsDir = join(root, "sessions");
				const logPath = join(root, "probe.jsonl");
				const eventsLogPath = join(root, "events.jsonl");
				for (const dir of [agentDir, homeDir, projectDir, sessionsDir]) {
					mkdirSync(dir);
				}
				writeFileSync(logPath, "");
				writeFileSync(eventsLogPath, "");
				// Spawned child sessions discover extensions in the agent directory; the parent
				// runs with --no-extensions and loads only the -e entries below.
				mkdirSync(join(agentDir, "extensions"));
				writeFileSync(join(agentDir, "extensions", "child-probe.ts"), `export { default } from ${JSON.stringify(pathToFileURL(CHILD_PROBE_ENTRY).href)};\n`);
				for (const [relative, content] of Object.entries(options.agentFiles ?? {})) {
					mkdirSync(dirname(join(agentDir, relative)), { recursive: true });
					writeFileSync(join(agentDir, relative), content);
				}
				const promptArgs = Object.entries(options.promptTemplates ?? {}).flatMap(([name, content]) => {
					const path = join(root, "prompts", `${name}.md`);
					mkdirSync(dirname(path), { recursive: true });
					writeFileSync(path, content);
					return ["--prompt-template", path];
				});
				writeFileSync(
					join(agentDir, "settings.json"),
					JSON.stringify({
						compaction: { enabled: false, keepRecentTokens: 1, ...options.settings?.compaction },
						retry: { enabled: false, ...options.settings?.retry },
					}),
				);
				const args = [
					"--no-extensions",
					"--no-skills",
					"--no-prompt-templates",
					"--no-themes",
					"--no-context-files",
					"--no-approve",
					"--offline",
					"--session-dir",
					sessionsDir,
					"-e",
					SCHEMATIC_ENTRY,
					"-e",
					PROBE_ENTRY,
					"-e",
					EVENTS_OBSERVER_ENTRY,
					...promptArgs,
					...(options.args ?? []),
				];
				const clientOptions: RpcClientOptions = {
					cliPath: CLI_PATH,
					cwd: projectDir,
					provider: PROBE_PROVIDER,
					model: PROBE_MODEL_ID,
					env: {
						PI_CODING_AGENT_DIR: agentDir,
						PI_OFFLINE: "1",
						HOME: homeDir,
						USERPROFILE: homeDir,
						[PROBE_LOG_ENV_VAR]: logPath,
						[EVENTS_LOG_ENV_VAR]: eventsLogPath,
						[EVENTS_OBSERVERS_ENV_VAR]: JSON.stringify(options.observers ?? []),
						FORCE_COLOR: "0",
						NODE_OPTIONS: "",
						...pathEnv(),
					},
					args,
				};
				const { client, events } = await startClient(clientOptions);
				return new RealHost(root, logPath, eventsLogPath, client, events, options);
			},
			() => {
				removeRoot(root);
			},
		);
	}

	get notifications(): Notification[] {
		return this.events
			.filter((event) => event.type === "extension_ui_request" && event.method === "notify")
			.map((event) => ({
				message: requireString(event, "message"),
				notifyType: event.notifyType === undefined ? undefined : requireString(event, "notifyType"),
			}));
	}

	get statuses(): Status[] {
		return projectStatuses(this.events);
	}

	/** Run an extension command; it must report "handled" without an extension_error, from the command or from any handler it triggers. */
	async command(text: string): Promise<void> {
		if (!text.startsWith("/")) {
			throw new Error(`command() needs a slash command, got: ${text}`);
		}
		const mark = this.events.length;
		const disposition = await this.client.prompt(text);
		if (disposition !== "handled") {
			throw new Error(`${text} reported "${disposition}", expected "handled"`);
		}
		const spaceIndex = text.indexOf(" ");
		const name = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		this.assertNoExtensionErrors(mark, text, `command:${name}`);
	}

	/**
	 * Submit `text` on an idle session whatever pi does with it: a command handled at once, a
	 * command that starts runs (`/handoff`), or a prompt (a prompt template); a step that starts
	 * `runs` runs. With no runs and a handled command it requires no extension_error, like `command`.
	 */
	async send(text: string, runs: number): Promise<void> {
		const mark = this.events.length;
		const disposition = await this.client.prompt(text);
		if (disposition !== "handled" && disposition !== "started") {
			throw new Error(`"${text}" reported "${disposition}", expected "handled" or "started"`);
		}
		if (runs === 0 && disposition === "handled") {
			this.assertNoExtensionErrors(mark, text);
			return;
		}
		await this.step(mark, `"${text}"`, runs);
	}

	/** Submit a user prompt on an idle session; a step that starts `runs` runs, its own included. */
	async say(text: string, runs: number): Promise<void> {
		const mark = this.events.length;
		const disposition = await this.client.prompt(text);
		if (disposition !== "started") {
			throw new Error(`"${text}" reported "${disposition}", expected "started"`);
		}
		await this.step(mark, `"${text}"`, runs);
	}

	/** Run a command whose handler starts a run on an idle session; a step that starts `runs` runs. */
	async turn(text: string, runs: number): Promise<void> {
		const mark = this.events.length;
		await this.command(text);
		await this.step(mark, text, runs);
	}

	async arm(calls: ScriptedStep[]): Promise<void> {
		await this.command("/" + PROBE_COMMAND.script + " " + JSON.stringify(calls));
	}

	/** Arm `calls` and say "go"; a step that starts `runs` runs. */
	async script(calls: ScriptedStep[], runs: number): Promise<void> {
		await this.arm(calls);
		await this.say("go", runs);
	}

	/** Wait for outstanding work; a step that starts `runs` runs. */
	async settle(runs: number): Promise<void> {
		await this.step(this.events.length, "settle", runs);
	}

	async entries(): Promise<{ entries: SessionEntry[]; leafId: string | null }> {
		return this.client.getEntries();
	}

	probeLog(): ProbeRecord[] {
		return readFileSync(this.logPath, "utf8")
			.split("\n")
			.filter((line) => line !== "")
			.map((line) => parseProbeRecord(line));
	}

	/** What the ordinary public-event observer extension recorded from the real `pi.events` bus, in delivery order. */
	observedEvents(): ObservedEventRecord[] {
		return readFileSync(this.eventsLogPath, "utf8")
			.split("\n")
			.filter((line) => line !== "")
			.map((line) => parseObservedEventRecord(line));
	}

	/** Handoff cuts the probe saw in turn_end boundaries, in order, with whether it dropped each one. */
	cuts(): Extract<ProbeRecord, { kind: "cut" }>[] {
		return this.probeLog().filter((record): record is Extract<ProbeRecord, { kind: "cut" }> => record.kind === "cut");
	}

	/** Navigate the tree to `entryId`; a step that starts `runs` runs. */
	async navigate(entryId: string, runs: number): Promise<void> {
		const mark = this.events.length;
		await this.command("/" + PROBE_COMMAND.tree + " " + entryId);
		await this.step(mark, `navigate to ${entryId}`, runs);
	}

	/**
	 * Wait for outstanding work and fail on any run no step expected, then stop the CLI and
	 * remove the temp root. Runs once: every call returns the first call's outcome.
	 */
	close(): Promise<void> {
		this.closing ??= withCleanup(
			() =>
				withCleanup(
					() => (this.exited ? Promise.resolve() : this.assertNoUnexpectedRuns()),
					() => this.client.stop(),
				),
			() => {
				removeRoot(this.root);
			},
		);
		return this.closing;
	}

	/**
	 * Wait until the pi process has exited on its own (a test that makes it exit mid-lifecycle),
	 * bounded by `timeoutMs`; returns the RPC client's exit error. Polls a cheap RPC request, which
	 * the client rejects once the process is gone. The close then skips its barrier.
	 */
	async waitForProcessExit(timeoutMs: number): Promise<string> {
		const deadline = performance.now() + timeoutMs;
		for (;;) {
			try {
				await this.client.getState();
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (/Agent process (exited|error)|not writable|stdin/.test(message)) {
					this.exited = true;
					return message;
				}
				throw error;
			}
			if (performance.now() >= deadline) {
				throw new Error(`The pi process did not exit within ${timeoutMs} ms. Stderr: ${this.client.getStderr()}`);
			}
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 25);
			});
		}
	}

	private async assertNoUnexpectedRuns(): Promise<void> {
		this.startBarrierPhase();
		await this.barrier(REAL_HOST_TIMEOUT_MS);
		const unexpected = countRuns(this.events) - this.stepRuns;
		if (unexpected !== 0) {
			throw new Error(`${unexpected} run(s) started outside every step; no step expected them`);
		}
	}

	/**
	 * Throw when any extension_error event, from a command or an event handler, arrived at or
	 * after `mark`. An error from extension path `commandPath` is reported as the command's own failure.
	 */
	private assertNoExtensionErrors(mark: number, action: string, commandPath?: string): void {
		const failures = this.events
			.slice(mark)
			.filter((event) => event.type === "extension_error")
			.filter((event) => !(this.allowObserverListenerErrors && isObserverListenerError(event)));
		const own = commandPath === undefined ? undefined : failures.find((event) => event.extensionPath === commandPath);
		if (own) {
			throw new Error(`${action} failed: ${requireString(own, "error")}`);
		}
		const failure = failures.at(0);
		if (!failure) {
			return;
		}
		throw new Error(
			`${action} raised an extension error in ${requireString(failure, "extensionPath")} ` +
				`(event ${requireString(failure, "event")}): ${requireString(failure, "error")}`,
		);
	}

	/**
	 * End a step that began at event index `mark`: wait for the barrier, require no extension_error
	 * since `mark`, then require exactly `runs` runs started since `mark`, counted by `countRuns`
	 * (the passes of one run up to its agent_settled are one run).
	 *
	 * A run a command handler starts (schematic's /handoff) is first visible to the probe at
	 * its "input" event, so a barrier can report quiet before that run has started. A step that has
	 * counted fewer runs than it expects therefore barriers again after the next observed event,
	 * inside the step's one `STEP_BUDGET_MS`; every round spends what is left of it, so a run that
	 * appears late still gets a barrier that measures it with quiet. More runs than expected, or
	 * the budget, fail.
	 */
	private async step(mark: number, action: string, runs: number): Promise<void> {
		this.startBarrierPhase();
		const deadline = performance.now() + STEP_BUDGET_MS;
		let rounds = 0;
		let started = 0;
		for (;;) {
			// Whole milliseconds: the probe takes the barrier deadline as a positive integer.
			const remaining = Math.floor(deadline - performance.now());
			if (remaining <= 0) {
				break;
			}
			rounds++;
			await this.barrier(remaining);
			this.assertNoExtensionErrors(mark, action);
			started = countRuns(this.events.slice(mark));
			if (started >= runs) {
				break;
			}
			// Wait for the event the missing run shows up as; the checks at the top of the
			// loop then decide whether the step has another round left.
			await this.waitForEvent(this.events.length, deadline);
		}
		this.stepRuns += started;
		if (started === runs) {
			return;
		}
		if (started > runs) {
			throw new Error(`${action} started ${started} run(s), expected ${runs}`);
		}
		throw new Error(
			`${action} started ${started} run(s), expected ${runs}; ` + `the ${STEP_BUDGET_MS} ms step budget expired after ${rounds} barrier round(s)`,
		);
	}

	/** Claim a barrier phase; the test timeout from `testTimeoutFor` bounds the body's phases, while the close's phase runs in the finish callback outside it and still counts toward REAL_HOST_MAX_BARRIERS_PER_TEST, so a body that used every phase fails the close with this error before its unexpected-run check runs. */
	private startBarrierPhase(): void {
		const phase = ++this.barrierPhases;
		if (phase > this.maxBarrierPhases) {
			throw new Error(
				`Barrier phase ${phase} exceeds the host's barrier phases (${this.maxBarrierPhases}), ` +
					"which sizes REAL_HOST_TEST_TIMEOUT_MS; raise it for this test",
			);
		}
	}

	/**
	 * Resolve on the next event the harness observes past index `seen`, or at `deadline`. The check
	 * before the subscription is what makes the wake-up complete: an event that arrived while the
	 * caller was counting resolves at once. Nothing else wakes the wait, so a barrier round that
	 * found nothing outstanding never spins.
	 */
	private async waitForEvent(seen: number, deadline: number): Promise<void> {
		if (this.events.length > seen) {
			return;
		}
		await new Promise<void>((resolve) => {
			const timer = setTimeout(
				() => {
					unsubscribe();
					resolve();
				},
				Math.max(deadline - performance.now(), 0),
			);
			const unsubscribe = this.client.onEvent(() => {
				if (this.events.length <= seen) {
					return;
				}
				clearTimeout(timer);
				unsubscribe();
				resolve();
			});
		});
	}

	/** Run `/e2e-barrier <id> <probeDeadlineMs>` and wait for its report; throws with the probe's outstanding items when it failed. */
	private async barrier(probeDeadlineMs: number): Promise<void> {
		const id = ++this.barrierRounds;
		const mark = this.events.length;
		const findReport = (): BarrierReport | undefined => {
			for (const event of this.events.slice(mark)) {
				if (event.type !== "extension_ui_request" || event.method !== "setStatus" || event.statusKey !== PROBE_BARRIER_STATUS_KEY) {
					continue;
				}
				const report = parseBarrierReport(requireString(event, "statusText"));
				if (report.id === id) {
					return report;
				}
			}
			return undefined;
		};
		await this.command(`/${PROBE_COMMAND.barrier} ${id} ${probeDeadlineMs}`);
		const waitMs = probeDeadlineMs + BARRIER_REPORT_MARGIN_MS;
		const report =
			findReport() ??
			(await new Promise<BarrierReport>((resolveWait, rejectWait) => {
				const timer = setTimeout(() => {
					unsubscribe();
					rejectWait(new Error(`Timed out after ${waitMs} ms waiting for barrier ${id} to report. Stderr: ${this.client.getStderr()}`));
				}, waitMs);
				const unsubscribe = this.client.onEvent(() => {
					let found: BarrierReport | undefined;
					try {
						found = findReport();
					} catch (error) {
						clearTimeout(timer);
						unsubscribe();
						rejectWait(error);
						return;
					}
					if (!found) {
						return;
					}
					clearTimeout(timer);
					unsubscribe();
					resolveWait(found);
				});
			}));
		if (report.failure !== null) {
			throw new Error(`Barrier ${id} failed: ${report.failure}`);
		}
	}
}

async function startClient(options: RpcClientOptions): Promise<{ client: RpcClient; events: RpcEvent[] }> {
	const client = new RpcClient(options);
	const events: RpcEvent[] = [];
	client.onEvent((event) => {
		events.push(event);
	});
	await cleanupOnFailure(
		async () => {
			await client.start();
			const commands = await client.getCommands();
			const names = new Set(commands.filter((command) => command.source === "extension").map((command) => command.name));
			const missing = REQUIRED_COMMANDS.filter((name) => !names.has(name));
			if (missing.length > 0) {
				throw new Error(`pi started without extension commands ${missing.join(", ")}. Stderr: ${client.getStderr()}`);
			}
		},
		() => client.stop(),
	);
	return { client, events };
}

function removeRoot(root: string): void {
	rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** The members of a Vitest test context `withRealHost` uses. */
export interface HostTestContext {
	signal: AbortSignal;
	onTestFinished(fn: () => Promise<void>, timeout?: number): void;
}

/**
 * Start a host and run `run` against it. The host closes once, from `t`'s finish callback,
 * whether the test passed, failed or timed out, a timeout during start included; a close error
 * is reported among the test's errors once. A body whose test timed out during start is not run.
 * The callback waits for the body to settle before it closes the host, so a timed-out body
 * finishes its step against a live host, bounded by its own deadlines, and does not run into the
 * next test.
 */
export async function withRealHost(t: HostTestContext, run: (host: RealHost) => void | Promise<void>, options?: RealHostOptions): Promise<void> {
	const starting = RealHost.start(options);
	let body: Promise<void> | undefined;
	// The explicit 0 keeps the close independent of the project's hookTimeout. Under a nonzero
	// hookTimeout (a global --hookTimeout, or another project) Vitest would fail the test with a hook
	// timeout while the close is still running and stop waiting, so the close would run on into the
	// next test.
	t.onTestFinished(async () => {
		let host: RealHost;
		try {
			host = await starting;
		} catch (error) {
			// A test that timed out cannot report the start error through the body any more.
			if (t.signal.aborted) {
				throw error;
			}
			return; // the start error already reached the test through the body
		}
		// No timeout on this wait, on purpose: every wait the harness gives a body has a deadline,
		// so a timed-out body settles on its own. Closing earlier would run the close's barrier while
		// the body is still in a step and report that step's runs as unexpected. A body that awaits
		// something without a deadline must bound that wait itself.
		await body?.catch(() => {
			/* The test already failed: through `await body`, or by its timeout while that await was pending. */
		});
		await host.close();
	}, 0);
	const host = await starting;
	t.signal.throwIfAborted();
	body = asPromise(() => run(host));
	await body;
}
