// Host adapter: drives the REAL pi CLI (`--mode rpc` subprocess, RpcClient) with the pi-schematic extension and
// the conformance probe extensions loaded. The fake LLM runs as a SEPARATE process (HTTP admin API), so it
// survives a SIGKILL of pi. Harness-only code: nothing here ships in src.
//
// Semantics worth knowing:
// - crash(): SIGKILL of pi, await exit. restart(reason) relaunches pi on the same agentDir/sessionDir/cwd and
//   makes the extension see session_start with that reason (verified against the harness probe log, which records
//   every session_start): startup = `--session <file>`; resume = fresh launch then RPC switch_session to <file>;
//   reload = `--session <file>` launch then the harness `/h-reload` command (ctx.reload()); fork = `--session <file>`
//   launch then RPC `clone` (fork at the leaf, so the fork inherits the ledger).
// - navigateBranch(id): `id` is only a label. The parent's active leaf moves to a SIBLING BRANCH, so everything
//   written so far (incl. a child's `started` ledger entry) is no longer on the active branch. Idle parent: the
//   harness `/h-rewind` command navigates the real session tree to the first entry and appends a marker entry
//   there (pi keeps the leaf only in memory; the marker makes the new branch the leaf on disk too). Parent
//   mid-turn (a spawn in flight; pi forbids tree navigation while streaming): deferred, applied to the session
//   FILE at crash()/restart() by appending a new root-level entry as last line (the leaf pi picks on reload).
// - restart() refuses when the parent session file is not on disk (pi would silently open a fresh session) and
//   verifies both the session_start reason and the session file the extension saw.
// - stdio is captured from the very first byte (listeners attach before RpcClient.start() yields).
// - ui.present=false is unsupported: pi's RPC mode always binds a UI context (ctx.hasUI is true).
import { spawn, ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import { REPO_ROOT, REGISTER_LOADER_URL } from "../../../paths.js";
import { PI_CLI_PATH, PI_ISOLATION_ARGS, assertExtensionCommands, piPathEnv, removeTempRoot, rpcChildProcess } from "../../../pi-cli.js";
import { observeToolResult, SPAWN_MUTANT_ENV, UnsupportedByAdapter, type Adapter, type StartConfig, type StdioObs, type ToolResultObs } from "../adapter.js";
import type { RestartReason } from "../types.js";
import { BaseAdapter, modelsJson, splitModel } from "./shared.js";
import { isRecord } from "../guards.js";

/** Message type as returned by pi's RPC client (avoids a direct pi-agent-core import). */
type AgentMessage = Awaited<ReturnType<RpcClient["getMessages"]>>[number];

const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEMATIC_ENTRY = resolve(REPO_ROOT, "index.ts");
const HARNESS_PROBE = resolve(HERE, "..", "probes", "harness-probe.ts");
const EFFECT_PROBE = resolve(HERE, "..", "probes", "effect-probe.ts");

/** A fake reply containing this text makes the effect probe hold the session after the reply is saved (see effect-probe.ts). */
const HOLD_AFTER_REPLY_MARKER = "HOLD-AFTER-REPLY";
const HARNESS_COMMANDS = ["h-reload", "h-refresh-models", "h-tools", "h-rewind", "h-ledger", "readonly"];
export interface SessionStartObs {
	reason: string;
	previousSessionFile: string | null;
	sessionFile: string | null;
}

/** Stringifies protocol scalars; anything else (absent, object) yields the fallback. */
function str(v: unknown, fallback = ""): string {
	if (typeof v === "string") {
		return v;
	}
	if (typeof v === "number" || typeof v === "boolean") {
		return String(v);
	}
	return fallback;
}

/** Narrows an RPC event / JSONL value to an object with a string `type`. */
function toEv(x: unknown): Ev | undefined {
	if (isRecord(x) && typeof x.type === "string") {
		return { ...x, type: x.type };
	}
	return undefined;
}

/** Reads mutable state through a call so control-flow narrowing from an earlier check cannot go stale across awaits. */
const isAlive = (l: Launch): boolean => l.alive;
const hasExited = (p: ChildProcess): boolean => p.exitCode !== null;

/** Delay while polling fake LLM port publication. */
const FAKE_PORT_POLL_MS = 25;
/** Deadline for fake LLM startup. */
const FAKE_PORT_TIMEOUT_MS = 20_000;
/** Grace period after SIGKILL before declaring pi stuck. */
const PI_KILL_WAIT_MS = 10_000;
/** Fake LLM graceful-stop wait. */
const FAKE_KILL_WAIT_MS = 2_000;
/** Parent turn settlement event deadline. */
const EVENT_TIMEOUT_MS = 80_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
interface Ev {
	type: string;
	[k: string]: unknown;
}

interface Launch {
	client: RpcClient;
	proc: ChildProcess;
	events: Ev[];
	exited: Promise<void>;
	alive: boolean;
}

/** Every pi / fake-LLM process this module started; SIGKILLed if the test process exits without stop(). */
const LIVE = new Set<ChildProcess>();
let exitHook = false;
function track(proc: ChildProcess): void {
	LIVE.add(proc);
	proc.once("exit", () => LIVE.delete(proc));
	if (!exitHook) {
		exitHook = true;
		process.once("exit", () => {
			for (const p of LIVE) {
				try {
					p.kill("SIGKILL");
				} catch {
					/* gone */
				}
			}
		});
	}
}

/** SIGKILLs a running pi and waits up to PI_KILL_WAIT_MS for it to exit; true once it has exited. */
async function sigkill(l: Launch): Promise<boolean> {
	if (l.alive) {
		try {
			l.proc.kill("SIGKILL");
		} catch {
			/* already gone */
		}
		await Promise.race([l.exited, sleep(PI_KILL_WAIT_MS)]);
	}
	return !isAlive(l);
}

export interface HostOptions {
	dir: string;
	/** Harness self-test only: notify `harness-start:<reason>` on every session_start; write a stray stdout line at load. */
	probe?: { notifyOnStart?: boolean; stray?: boolean };
}

export class HostAdapter extends BaseAdapter implements Adapter {
	readonly name = "host";
	readonly tiers = ["core", "host"] as const;
	readonly defaultTimeoutMs = 90_000;
	readonly skipUnsupported = true;
	private readonly harnessLog: string;
	private fakeProc: ChildProcess | undefined;
	private fakeStderr = "";
	private launch: Launch | undefined;
	private stderrText = "";
	private stdoutText = "";
	private parentModel = "fake/fake-a";
	private sessionFile: string | undefined;
	private pendingBranch: string | undefined;
	private busy = 0;
	/** Set by stop(): an in-flight step (e.g. after a scenario timeout) must not launch new processes. */
	private stopped = false;
	private readonly probe: HostOptions["probe"];

	constructor(opts: HostOptions) {
		super(opts.dir);
		this.probe = opts.probe;
		this.harnessLog = join(opts.dir, "harness.jsonl");
	}

	// ── processes ───────────────────────────────────────────────────────

	private async startFake(): Promise<void> {
		if (this.stopped) {
			throw new Error("host adapter: stopped");
		}
		const portFile = join(this.dir, "fake.port");
		const proc = spawn(
			process.execPath,
			["--import", REGISTER_LOADER_URL, resolve(REPO_ROOT, "tests", "fake-llm", "server.ts"), "--port", "0", "--port-file", portFile],
			{
				cwd: REPO_ROOT,
				env: { ...process.env, NODE_OPTIONS: "" },
				stdio: ["ignore", "ignore", "pipe"],
			},
		);
		this.fakeProc = proc;
		track(proc);
		proc.stderr.on("data", (d) => {
			this.fakeStderr += String(d);
		});
		const exited = new Promise<never>((_, rej) =>
			proc.once("exit", (c, s) => {
				rej(new Error(`fake LLM process exited early (code=${String(c)} signal=${String(s)}): ${this.fakeStderr}`));
			}),
		);
		exited.catch(() => undefined);
		const deadline = performance.now() + FAKE_PORT_TIMEOUT_MS;
		for (;;) {
			if (existsSync(portFile)) {
				const port = (await readFile(portFile, "utf8")).trim();
				if (/^\d+$/.test(port)) {
					this.fake.attach(`http://127.0.0.1:${port}`);
					return;
				}
			}
			if (proc.exitCode !== null) {
				throw new Error(`fake LLM process exited early (code=${proc.exitCode}): ${this.fakeStderr}`);
			}
			if (performance.now() > deadline) {
				throw new Error(`fake LLM process did not publish a port: ${this.fakeStderr}`);
			}
			await sleep(FAKE_PORT_POLL_MS);
		}
	}

	private async launchPi(sessionFile: string | undefined): Promise<Launch> {
		if (this.stopped) {
			throw new Error("host adapter: stopped (scenario already torn down)");
		}
		const homeDir = join(this.dir, "home");
		await mkdir(homeDir, { recursive: true });
		const { provider, modelId } = splitModel(this.parentModel);
		const args = [
			...PI_ISOLATION_ARGS,
			"--session-dir",
			this.sessionDir,
			"-e",
			SCHEMATIC_ENTRY,
			"-e",
			EFFECT_PROBE,
			"-e",
			HARNESS_PROBE,
			...(this.parentTools.length > 0 ? ["--tools", this.parentTools.join(",")] : ["--no-tools"]),
			...(this.persisted ? [] : ["--no-session"]),
			...(sessionFile !== undefined && sessionFile !== "" ? ["--session", sessionFile] : []),
		];
		const client = new RpcClient({
			cliPath: PI_CLI_PATH,
			cwd: this.cwd,
			provider,
			model: modelId,
			args,
			// RpcClient merges process.env underneath: pin everything pi or Node could pick up from the developer machine.
			env: {
				PI_CODING_AGENT_DIR: this.agentDir,
				PI_CODING_AGENT_SESSION_DIR: this.sessionDir,
				PI_OFFLINE: "1",
				PI_SKIP_VERSION_CHECK: "1",
				PI_TELEMETRY: "0",
				PI_TIMING: "",
				PI_STARTUP_BENCHMARK: "",
				PI_EXPERIMENTAL: "",
				PI_PACKAGE_DIR: "",
				HOME: homeDir,
				USERPROFILE: homeDir,
				XDG_CONFIG_HOME: join(homeDir, ".config"),
				XDG_DATA_HOME: join(homeDir, ".local", "share"),
				XDG_CACHE_HOME: join(homeDir, ".cache"),
				XDG_STATE_HOME: join(homeDir, ".local", "state"),
				NO_PROXY: "127.0.0.1,localhost",
				no_proxy: "127.0.0.1,localhost",
				CONFORMANCE_HARNESS_LOG: this.harnessLog,
				CONFORMANCE_HARNESS_PROBE: JSON.stringify(this.probe ?? {}),
				CONFORMANCE_HOLD_AFTER_REPLY: HOLD_AFTER_REPLY_MARKER,
				FORCE_COLOR: "0",
				NODE_OPTIONS: "",
				...piPathEnv(),
				// Mutant switch (empty = off): pinned explicitly so it can never be dropped from, or leak into, the pi child.
				[SPAWN_MUTANT_ENV]: process.env[SPAWN_MUTANT_ENV] ?? "",
			},
		});
		const events: Ev[] = [];
		let spawned: ChildProcess | undefined;
		try {
			// RpcClient.start() spawns synchronously before its first await: attach every listener before any output.
			const starting = client.start();
			const proc = rpcChildProcess(client);
			spawned = proc;
			const l: Launch = { client, proc, events, exited: Promise.resolve(), alive: true };
			// Events are delivered asynchronously, so registering after the synchronous spawn misses nothing.
			client.onEvent((e) => {
				const ev = toEv(e);
				if (ev !== undefined) {
					events.push(ev);
					this.onEvent(l, ev);
				}
			});
			track(proc);
			l.exited = new Promise<void>((r) => {
				if (proc.exitCode !== null) {
					l.alive = false;
					r();
				} else {
					proc.once("exit", () => {
						l.alive = false;
						r();
					});
				}
			});
			// Non-protocol stdout lines: anything that is not a JSON object with a string `type`.
			let buf = "";
			proc.stdout?.on("data", (d) => {
				buf += String(d);
				let i: number;
				while ((i = buf.indexOf("\n")) >= 0) {
					const line = buf.slice(0, i).replace(/\r$/, "");
					buf = buf.slice(i + 1);
					if (line.trim() === "") {
						continue;
					}
					try {
						const j: unknown = JSON.parse(line);
						if (toEv(j) !== undefined) {
							continue;
						}
					} catch {
						/* not protocol */
					}
					this.stdoutText += `${line}\n`;
				}
			});
			proc.stderr?.on("data", (d) => {
				this.stderrText += String(d);
			});
			await starting;
			// stop() may have run while pi was starting, before this launch was assigned: it cannot have killed it.
			if (this.isStopped()) {
				throw new Error("host adapter: stopped while pi was starting");
			}
			await assertExtensionCommands(client, HARNESS_COMMANDS);
			return l;
		} catch (e: unknown) {
			try {
				spawned?.kill("SIGKILL");
			} catch {
				/* ignore */
			}
			throw e;
		}
	}

	private onEvent(l: Launch, e: Ev): void {
		if (e.type !== "extension_ui_request") {
			return;
		}
		const id = str(e.id);
		const respond = (payload: Record<string, unknown>) => {
			try {
				l.proc.stdin?.write(`${JSON.stringify({ type: "extension_ui_response", id, ...payload })}\n`);
			} catch {
				/* process gone */
			}
		};
		switch (e.method) {
			case "notify":
				this.notes.push({ level: str(e.notifyType, "info"), text: str(e.message) });
				break;
			case "confirm":
				this.prompts.push({ title: str(e.title), message: str(e.message) });
				respond({ confirmed: this.confirmAnswer === "yes" });
				break;
			case "select":
			case "input":
			case "editor":
				this.prompts.push({ title: str(e.title), message: "" });
				respond({ cancelled: true });
				break;
			default:
				break; // setStatus / setWidget / setTitle / ...: fire-and-forget
		}
	}

	private get cur(): Launch {
		if (!this.launch) {
			throw new Error("host adapter: pi is not running (not started)");
		}
		return this.launch;
	}
	private get live(): Launch {
		const l = this.cur;
		if (!l.alive) {
			throw new Error("host adapter: pi process is not running (crashed or exited)");
		}
		return l;
	}

	/**
	 * Deterministic "startup handlers finished" barrier. pi's RPC mode awaits `bindExtensions` (which awaits every
	 * `session_start` handler) before it attaches the stdin line reader, so a `get_state` round-trip is answered only
	 * after those handlers settled; stdout is ordered, so all their notifications/events precede the response.
	 * Work a handler fires and forgets is NOT covered: the feature reports synchronously (or awaited) from session_start.
	 */
	private async settleStartup(): Promise<void> {
		await this.live.client.getState();
	}

	private async refreshSessionFile(): Promise<void> {
		try {
			const st = await this.live.client.getState();
			this.sessionFile = st.sessionFile;
		} catch {
			/* keep the last known file */
		}
	}

	// ── lifecycle ───────────────────────────────────────────────────────

	async start(cfg: StartConfig): Promise<void> {
		const { given } = cfg;
		if (given.ui?.present === false) {
			throw new UnsupportedByAdapter("ui.present=false: pi's RPC mode always binds a UI context (ctx.hasUI is true)");
		}
		this.applyGiven(given);
		this.parentModel = given.parent?.model ?? this.parentModel;
		await mkdir(this.dir, { recursive: true });
		await this.startFake();
		await this.writeAgentConfig(given);
		await writeFile(this.harnessLog, "");
		this.launch = await this.launchPi(undefined);
		await this.refreshSessionFile();
		if (given.defaultScript) {
			await this.fake.setDefault(given.defaultScript);
		}
	}

	private async killPi(): Promise<void> {
		const l = this.launch;
		if (!l) {
			return;
		}
		await sigkill(l);
	}

	/** Reads `stopped` through a call: stop() can flip it during an await, which narrowing would not see. */
	private isStopped(): boolean {
		return this.stopped;
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.pendingBranch = undefined;
		await this.killPi();
		const f = this.fakeProc;
		if (f !== undefined && !hasExited(f)) {
			f.kill("SIGTERM");
			await Promise.race([
				new Promise<void>((r) =>
					f.once("exit", () => {
						r();
					}),
				),
				sleep(FAKE_KILL_WAIT_MS),
			]);
			if (!hasExited(f)) {
				f.kill("SIGKILL");
			}
		}
		removeTempRoot(this.dir);
	}

	async crash(): Promise<void> {
		const l = this.cur;
		await this.applyPendingBranchAfterKill(l);
	}

	/** SIGKILL pi, wait for exit, then apply a deferred navigateBranch to the session file. */
	private async applyPendingBranchAfterKill(l: Launch): Promise<void> {
		if (!(await sigkill(l))) {
			throw new Error("crash: pi did not exit after SIGKILL");
		}
		await this.applyPendingBranch();
	}

	private async applyPendingBranch(): Promise<void> {
		const label = this.pendingBranch;
		this.pendingBranch = undefined;
		if (label === undefined) {
			return;
		}
		if (this.launch?.alive === true) {
			throw new Error("navigateBranch: internal error, deferred branch applied while pi is running");
		}
		if (this.sessionFile === undefined || this.sessionFile === "" || !existsSync(this.sessionFile)) {
			throw new Error(`navigateBranch(${label}): parent session file ${this.sessionFile ?? "(none)"} is not on disk; cannot move the active branch`);
		}
		const id = `br${Math.random().toString(16).slice(2, 8)}`;
		const entry = {
			type: "custom",
			customType: "conformance-branch",
			data: { label },
			id,
			parentId: null,
			timestamp: new Date(performance.timeOrigin + performance.now()).toISOString(),
		};
		const raw = await readFile(this.sessionFile, "utf8");
		await appendFile(this.sessionFile, `${raw.endsWith("\n") || raw === "" ? "" : "\n"}${JSON.stringify(entry)}\n`);
	}

	/** Reasons pi's session_start fired with, in order (all launches). */
	sessionStarts(): SessionStartObs[] {
		return readFileSync(this.harnessLog, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((l): SessionStartObs => {
				const j: unknown = JSON.parse(l);
				if (!isRecord(j) || typeof j.reason !== "string") {
					throw new Error(`harness log: malformed session_start line: ${l}`);
				}
				return {
					reason: j.reason,
					previousSessionFile: typeof j.previousSessionFile === "string" ? j.previousSessionFile : null,
					sessionFile: typeof j.sessionFile === "string" ? j.sessionFile : null,
				};
			});
	}

	async restart(reason: RestartReason): Promise<void> {
		await this.killPi();
		await this.applyPendingBranch();
		const file = this.sessionFile;
		// pi's `--session <missing>` silently creates a fresh session: that would turn every restart check vacuous.
		if (file === undefined || file === "" || !existsSync(file)) {
			throw new Error(`restart(${reason}): the parent session file ${file ?? "(none)"} is not on disk (not persisted / never flushed)`);
		}
		const before = this.sessionStarts().length;
		this.abortRequested = false;
		const notesBefore = this.notes.length;
		this.launch = await this.launchPi(reason === "resume" ? undefined : file);
		if (reason !== "startup") {
			// resume/reload/fork go through a harness startup first (fresh session for resume, the parent file for
			// reload/fork). Its notifications would let a feature that reports only on startup (or scans every child
			// regardless of session) pass a resume/reload/fork check: settle, then drop them as harness artefacts.
			await this.settleStartup();
			this.notes.splice(notesBefore);
		}
		if (reason === "resume") {
			const r = await this.launch.client.switchSession(file);
			if (r.cancelled) {
				throw new Error("restart(resume): switch_session was cancelled");
			}
		} else {
			if (reason === "reload") {
				await this.command("h-reload", "");
			} else if (reason === "fork") {
				const r = await this.launch.client.clone();
				if (r.cancelled) {
					throw new Error("restart(fork): clone was cancelled");
				}
			}
		}
		await this.refreshSessionFile();
		const seen = this.sessionStarts().slice(before);
		const last = seen.at(-1);
		if (last?.reason !== reason) {
			throw new Error(`restart(${reason}): extension saw session_start reasons [${seen.map((s) => s.reason).join(", ")}], expected last "${reason}"`);
		}
		// startup/resume/reload must land on the crashed parent file; fork must branch off it.
		const onFile = reason === "fork" ? last.previousSessionFile : last.sessionFile;
		if (onFile !== file) {
			throw new Error(
				`restart(${reason}): session_start ${reason === "fork" ? "previousSessionFile" : "sessionFile"} ${String(onFile)} is not the parent file ${file}`,
			);
		}
		if (reason === "fork" && (last.sessionFile === null || last.sessionFile === "" || last.sessionFile === file)) {
			throw new Error(`restart(fork): no new session file (got ${String(last.sessionFile)})`);
		}
		// Startup handlers must have finished before the scenario observes anything.
		await this.settleStartup();
	}

	async newSession(): Promise<void> {
		this.abortRequested = true;
		const r = await this.live.client.newSession();
		if (r.cancelled) {
			throw new Error("newSession was cancelled");
		}
		await this.refreshSessionFile();
	}

	async switchSession(to: string): Promise<void> {
		this.abortRequested = true;
		const r = await this.live.client.switchSession(to);
		if (r.cancelled) {
			throw new Error("switchSession was cancelled");
		}
		await this.refreshSessionFile();
	}

	// ── drive ───────────────────────────────────────────────────────────

	private waitEvent(l: Launch, from: number, pred: (e: Ev) => boolean, timeoutMs = EVENT_TIMEOUT_MS): Promise<void> {
		if (l.events.slice(from).some(pred)) {
			return Promise.resolve();
		}
		return new Promise<void>((res, rej) => {
			let done = false;
			const finish = (fn: () => void) => {
				if (done) {
					return;
				}
				done = true;
				off();
				clearTimeout(timer);
				fn();
			};
			const off = l.client.onEvent(() => {
				if (l.events.slice(from).some(pred)) {
					finish(res);
				}
			});
			const timer = setTimeout(() => {
				finish(() => {
					rej(new Error("timed out waiting for the parent turn to settle"));
				});
			}, timeoutMs);
			void l.exited.then(() => {
				finish(() => {
					rej(new Error("pi process exited while a parent turn was running"));
				});
			});
		});
	}

	/** Sends a prompt and waits for the run to settle. Returns messages added by the turn. */
	private async turn(text: string): Promise<AgentMessage[]> {
		const l = this.live;
		const before = (await l.client.getMessages()).length;
		const mark = l.events.length;
		const disposition = await l.client.prompt(text);
		if (disposition === "queued") {
			throw new Error("parent prompt was queued behind a running turn (scenario drives two foreground turns at once)");
		}
		if (disposition === "started") {
			await this.waitEvent(l, mark, (e) => e.type === "agent_settled");
		}
		return (await l.client.getMessages()).slice(before);
	}

	private collect(added: AgentMessage[]): ToolResultObs[] {
		const out: ToolResultObs[] = [];
		for (const m of added) {
			if (m.role === "toolResult") {
				const text = m.content
					.map((c) => (c.type === "text" ? c.text : undefined))
					.filter((t): t is string => t !== undefined)
					.join("");
				out.push(observeToolResult(m.toolName, m.isError, text));
			}
		}
		this.results.push(...out);
		const lastAssistant = [...added].reverse().find((m) => m.role === "assistant");
		if (lastAssistant?.role === "assistant" && lastAssistant.stopReason === "error" && !this.abortRequested) {
			throw new Error(`parent prompt failed: ${lastAssistant.errorMessage ?? "unknown error"}`);
		}
		return out;
	}

	protected parentTurn(text: string): Promise<ToolResultObs[]> {
		return this.tracked(async () => this.collect(await this.turn(text)));
	}

	private async tracked<T>(fn: () => Promise<T>): Promise<T> {
		this.busy++;
		try {
			return await fn();
		} finally {
			this.busy--;
			await this.refreshSessionFile().catch(() => undefined);
			// A navigateBranch deferred during this turn that no crash consumed: apply it now that pi is idle
			// (never drop it silently, that would make branch assertions vacuous).
			if (this.busy === 0 && this.pendingBranch !== undefined && this.launch?.alive === true) {
				this.pendingBranch = undefined;
				await this.command("h-rewind", "");
			}
		}
	}

	async command(name: string, args: string): Promise<void> {
		const l = this.live;
		const known = (await l.client.getCommands()).some((command) => command.name === name);
		if (!known) {
			throw new Error(`unknown command /${name} (not registered by any loaded extension)`);
		}
		const mark = l.events.length;
		const disposition = await l.client.prompt(`/${name}${args ? ` ${args}` : ""}`);
		if (disposition !== "handled") {
			throw new Error(`command /${name} reported "${disposition}", expected "handled"`);
		}
		const error = l.events.slice(mark).find((event) => event.type === "extension_error");
		if (error) {
			throw new Error(`command /${name} failed: ${String(error.event)}: ${String(error.error)}`);
		}
	}

	async abortCurrent(): Promise<void> {
		this.abortRequested = true;
		const l = this.launch;
		if (l?.alive !== true) {
			return;
		}
		try {
			await l.client.abort();
		} catch {
			/* process may have just died */
		}
	}

	async setModelAvailable(model: string, available: boolean): Promise<void> {
		this.availability[model] = available;
		await writeFile(join(this.agentDir, "models.json"), modelsJson(this.fake.url, this.availability));
		await this.command("h-refresh-models", "");
	}

	async setParentModel(model: string): Promise<void> {
		const { provider, modelId } = splitModel(model);
		await this.live.client.setModel(provider, modelId);
		this.parentModel = model;
	}

	async setParentTools(names: string[]): Promise<void> {
		this.parentTools = names;
		await this.command("h-tools", names.join(","));
	}

	async navigateBranch(id: string): Promise<void> {
		if (this.busy > 0) {
			this.pendingBranch = id;
			return;
		}
		await this.command("h-rewind", "");
	}

	// ── observe ─────────────────────────────────────────────────────────

	stdio(): StdioObs {
		return { stdout: this.stdoutText, stderr: this.stderrText };
	}
	parentSessionHandle(): string | undefined {
		return this.sessionFile;
	}

	/** Test-only: pi's own view, e.g. getTree(). */
	rpcClient(): RpcClient {
		return this.live.client;
	}
}
