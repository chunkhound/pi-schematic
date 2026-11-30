// Conformance runner: loads YAML scenarios, validates them against schema/scenario.schema.json, drives an
// Adapter step by step and evaluates assertions. Stack-neutral except for `defaultAdapterFactory`.
import { readdir, readFile, rm } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import type { RequestRecord } from "../../fake-llm/server.js";
import { SPAWN_MUTANT_ENV, UnsupportedByAdapter, type Adapter, type ToolResultObs, type UiPromptObs } from "./adapter.js";
import { InProcessAdapter } from "./adapters/in-process.js";
import { isRecord, trusted } from "./guards.js";
import { validateAgainstSchema } from "./schema-validate.js";
import type { Assertion, RequestCheck, Scenario, Step, StrList, ToolResultMatch } from "./types.js";

const HERE = resolve(fileURLToPath(new URL(".", import.meta.url)));
export const FIXTURES_DIR = join(HERE, "fixtures");
export const SCENARIOS_DIR = join(HERE, "scenarios");
const REQUIREMENTS_FILE = join(HERE, "requirements.yaml");
const MUTANTS_FILE = join(HERE, "mutants.yaml");

/** The adapter owns its fake LLM (`adapter.fake`): in-process starts one inline, the host adapter a separate process. */
export type AdapterFactory = (ctx: { dir: string }) => Adapter;
const defaultAdapterFactory: AdapterFactory = ({ dir }) => new InProcessAdapter({ dir });

export type AdapterMode = "mixed" | "host" | "in-process";

/** Selects the adapter without loading host-only dependencies for in-process runs. */
export async function adapterForMode(mode = process.env.CONFORMANCE_ADAPTER ?? "mixed"): Promise<{
	mode: AdapterMode;
	runsOnHost: (sc: Scenario) => boolean;
	skipped: (sc: Scenario) => boolean;
	factoryFor: (sc: Scenario) => AdapterFactory | undefined;
}> {
	if (mode !== "mixed" && mode !== "host" && mode !== "in-process") {
		throw new Error(`CONFORMANCE_ADAPTER must be mixed|host|in-process, got ${mode}`);
	}
	const hostModule = mode === "in-process" ? undefined : await import("./adapters/host.js");
	const hostFactory: AdapterFactory | undefined = hostModule === undefined ? undefined : ({ dir }) => new hostModule.HostAdapter({ dir });
	const runsOnHost = (sc: Scenario): boolean => mode === "host" || (mode === "mixed" && sc.tier === "host");
	const skipped = (sc: Scenario): boolean => (mode === "in-process" && sc.tier === "host") || (mode === "host" && sc.given?.ui?.present === false);
	return {
		mode,
		runsOnHost,
		skipped,
		factoryFor: (sc) => (runsOnHost(sc) ? hostFactory : undefined),
	};
}

// ── loading + validation ────────────────────────────────────────────────

type Json = unknown;
type RecordValue = Record<string, Json>;

const isArray = (value: Json): value is Json[] => Array.isArray(value);
const str = (value: Json): string | undefined => (typeof value === "string" ? value : undefined);
/** Non-empty string (the truthiness the scenario fields had before strict-boolean-expressions). */
const present = (value: StrList | object | undefined): boolean => value !== undefined && value !== "";
const has = (value: string | undefined): value is string => value !== undefined && value !== "";

/** Index access that admits a missing key (tsconfig lacks noUncheckedIndexedAccess). */
const lookup = <V>(record: Record<string, V | undefined>, key: string): V | undefined => record[key];

type SchemaDoc = Parameters<typeof validateAgainstSchema>[0];

let schemaCache: SchemaDoc | undefined;
async function loadSchema(): Promise<SchemaDoc> {
	if (schemaCache === undefined) {
		const parsed: unknown = JSON.parse(await readFile(join(HERE, "schema", "scenario.schema.json"), "utf8"));
		if (!isRecord(parsed)) {
			throw new Error("scenario schema must be a JSON object");
		}
		schemaCache = parsed;
	}
	return schemaCache;
}

export interface LoadedScenario {
	file: string;
	scenario?: Scenario;
	errors: string[];
}

export async function validateScenarioValue(value: unknown): Promise<string[]> {
	return validateAgainstSchema(await loadSchema(), value);
}

export async function loadScenarioFile(file: string): Promise<LoadedScenario> {
	let doc: unknown;
	try {
		doc = parse(await readFile(file, "utf8"));
	} catch (e) {
		return { file, errors: [`YAML parse error: ${e instanceof Error ? e.message : String(e)}`] };
	}
	// Matrix templates may contain `${case.*}` values whose concrete type is supplied
	// by the row (for example an object fake-server step), so validate expanded cases.
	if (isRecord(doc) && Boolean(doc.matrix)) {
		return { file, scenario: trusted<Scenario>(doc), errors: [] };
	}
	const errors = await validateScenarioValue(doc);
	return errors.length ? { file, errors } : { file, scenario: trusted<Scenario>(doc), errors: [] };
}

/** Expands a `matrix` scenario into one scenario per case row, substituting `${case.<key>}` values. */
function expandMatrix(sc: Scenario): Scenario[] {
	if (!sc.matrix) {
		return [sc];
	}
	const replace = (value: Json, row: RecordValue): Json => {
		if (typeof value === "string") {
			const exact = /^\$\{case\.([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
			if (exact) {
				const key = exact.at(1);
				if (key === undefined || !(key in row)) {
					throw new Error(`matrix case ${String(str(row.name))}: unknown value ${String(key)}`);
				}
				return row[key];
			}
			return value.replace(/\$\{case\.([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m: string, key: string) => {
				if (!(key in row)) {
					throw new Error(`matrix case ${String(str(row.name))}: unknown value ${key}`);
				}
				return String(row[key]);
			});
		}
		if (isArray(value)) {
			return value.map((item) => replace(item, row));
		}
		if (isRecord(value)) {
			return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replace(item, row)]));
		}
		return value;
	};
	return sc.matrix.case.map((row) => {
		const { matrix: _matrix, ...plain } = sc;
		const replaced = replace(plain, row);
		// Each expanded case is schema-validated by loadScenarioDir before it is used.
		return trusted<Scenario>({ ...(isRecord(replaced) ? replaced : {}), id: `${sc.id}[${row.name}]` });
	});
}
/** Loads every *.yaml/*.yml in `dir` (non-recursive, sorted). Duplicate ids are reported as errors. */
export async function loadScenarioDir(dir: string): Promise<LoadedScenario[]> {
	const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => /\.ya?ml$/.test(n)).sort();
	const out: LoadedScenario[] = [];
	const seen = new Map<string, string>();
	for (const n of names) {
		const l = await loadScenarioFile(join(dir, n));
		if (l.scenario) {
			try {
				for (const scenario of expandMatrix(l.scenario)) {
					const validationErrors = await validateScenarioValue(scenario);
					if (validationErrors.length) {
						out.push({ file: l.file, errors: validationErrors });
						continue;
					}
					const item: LoadedScenario = { file: l.file, scenario, errors: [] };
					const prev = seen.get(scenario.id);
					if (prev !== undefined) {
						item.errors.push(`duplicate scenario id ${scenario.id} (also in ${prev})`);
						delete item.scenario;
					} else {
						seen.set(scenario.id, n);
					}
					out.push(item);
				}
			} catch (e) {
				out.push({ file: l.file, errors: [`matrix expansion error: ${e instanceof Error ? e.message : String(e)}`] });
			}
		} else {
			out.push(l);
		}
	}
	return out;
}

// ── requirement coverage (separate check) ───────────────────────────────

export interface RequirementDef {
	id: string;
	area?: string;
	text?: string;
}
export async function loadRequirements(file = REQUIREMENTS_FILE): Promise<RequirementDef[]> {
	const doc: unknown = parse(await readFile(file, "utf8"));
	const requirements = isRecord(doc) ? doc.requirements : undefined;
	return isArray(requirements) ? trusted<RequirementDef[]>(requirements) : [];
}
export interface MutantDef {
	id: string;
	scenarios: string[];
}
export async function loadMutants(file = MUTANTS_FILE): Promise<MutantDef[]> {
	const doc: unknown = parse(await readFile(file, "utf8"));
	const mutants = isRecord(doc) && isRecord(doc.mutants) ? doc.mutants : {};
	return Object.entries(mutants).map(([id, scenarios]) => ({ id, scenarios: isArray(scenarios) ? trusted<string[]>(scenarios) : [] }));
}
export interface CoverageReport {
	/** Passing scenarios only. */
	covered: Record<string, string[]>;
	onlySkipped: Record<string, string[]>;
	uncovered: string[];
	/** Requirement ids named by scenarios but absent from requirements.yaml. */
	unknown: { scenario: string; id: string }[];
	ok: boolean;
}
export function checkRequirementCoverage(scenarios: Scenario[], requirements: RequirementDef[], results?: ScenarioResult[]): CoverageReport {
	const known = new Set(requirements.map((r) => r.id));
	const covered: Record<string, string[]> = Object.fromEntries(requirements.map((r) => [r.id, [] as string[]]));
	const onlySkipped: Record<string, string[]> = Object.fromEntries(requirements.map((r) => [r.id, [] as string[]]));
	const unknown: CoverageReport["unknown"] = [];
	const status = new Map(results?.map((r) => [r.id, r.status]));
	for (const s of scenarios) {
		for (const id of s.requirements) {
			if (!known.has(id)) {
				unknown.push({ scenario: s.id, id });
				continue;
			}
			const outcome = status.get(s.id);
			if (outcome === "pass" || results === undefined) {
				covered[id].push(s.id);
			} else if (outcome === "skip") {
				onlySkipped[id].push(s.id);
			}
		}
	}
	const uncovered = requirements.map((r) => r.id).filter((id) => covered[id].length === 0);
	return { covered, onlySkipped, uncovered, unknown, ok: uncovered.length === 0 && unknown.length === 0 };
}
export function formatCoverage(r: CoverageReport): string {
	const lines = Object.entries(r.covered).map(([id, ss]) => {
		const skipped = lookup(r.onlySkipped, id);
		const label = ss.length > 0 ? "✓ covered-by-pass" : (skipped?.length ?? 0) > 0 ? "~ only-skipped" : "✗ uncovered";
		return `${label} ${id}: ${(ss.length > 0 ? ss : (skipped ?? [])).join(", ") || "(no scenario)"}`;
	});
	for (const u of r.unknown) {
		lines.push(`? ${u.id} referenced by ${u.scenario} is not in requirements.yaml`);
	}
	return lines.join("\n");
}

// ── run model ───────────────────────────────────────────────────────────

type Status = "pass" | "fail" | "skip";
/** Where the FIRST recorded failure came from (mutant gate kill attribution).
 *  `assertion` = a `when` expect step or `then` assertion (`phase`+`index` identify it); `error` = abort/timeout/capture/DSL/invalid;
 *  `invariant` = global post-run checks (exhaustion, unconsumed script, unjoined background); `step` = a non-assertion step recorded a failure. */
export interface FailureLocation {
	kind: "assertion" | "error" | "invariant" | "step";
	phase?: "when" | "then";
	index?: number;
}
export interface ScenarioResult {
	id: string;
	status: Status;
	failures: string[];
	skipReason?: string;
	durationMs: number;
	firstFailure?: FailureLocation;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const VAR_RE = /\$\$|\$([A-Za-z_][A-Za-z0-9_]*)/g;

function substituteValue(value: Json, vars: Record<string, string>): Json {
	if (typeof value === "string") {
		return value.replace(VAR_RE, (match: string, name?: string) => {
			if (match === "$$") {
				return "$";
			}
			if (name === undefined || !(name in vars)) {
				throw new Error(`unknown variable $${String(name)} (captured so far: ${Object.keys(vars).join(", ") || "none"})`);
			}
			return vars[name] ?? "";
		});
	}
	if (isArray(value)) {
		return value.map((item) => substituteValue(item, vars));
	}
	if (isRecord(value)) {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substituteValue(item, vars)]));
	}
	return value;
}

function substitute<T>(value: T, vars: Record<string, string>): T {
	// Only string leaves are replaced, so the shape of `value` is preserved.
	return trusted<T>(substituteValue(value, vars));
}

type Entry<T> = T extends unknown ? { [K in keyof T]: { kind: K; value: T[K] } }[keyof T] : never;

type Handlers<U> = {
	[K in U extends unknown ? keyof U : never]: (value: U extends Record<K, infer V> ? V : never) => Promise<void> | void;
};

function entry<T extends object>(value: T): Entry<T> {
	const kind = Object.keys(value).at(0);
	if (kind === undefined) {
		throw new Error("step has no kind");
	}
	// `kind` is one of `value`'s own keys, so the pair is a member of Entry<T>.
	return trusted<Entry<T>>({ kind, value: Reflect.get(value, kind) });
}

function getPath(root: Json, path: string): Json {
	let current: Json = root;
	for (const part of path
		.replace(/\[(\d+|-\d+)\]/g, ".$1")
		.split(".")
		.filter(Boolean)) {
		if (current === undefined || current === null) {
			return undefined;
		}
		current = /^-?\d+$/.test(part) ? (isArray(current) ? current.at(Number(part)) : undefined) : isRecord(current) ? current[part] : undefined;
	}
	return current;
}

const list = (v: StrList | undefined): string[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const show = (v: unknown) => JSON.stringify(v);
function diff(label: string, expected: unknown, actual: unknown): string {
	return `${label}\n    expected: ${show(expected)}\n    actual:   ${show(actual)}`;
}
function isSubsequence(want: string[], have: string[], hit: (w: string, h: string) => boolean): boolean {
	let i = 0;
	for (const h of have) {
		const w = want.at(i);
		if (w !== undefined && hit(w, h)) {
			i++;
		}
	}
	return i === want.length;
}

type UiPromptsCheck = Extract<Assertion, { uiPrompts: unknown }>["uiPrompts"];

interface Mark {
	requests: Record<string, number>;
	total: number;
	maxSeq: number;
	digest: string;
	notifications: number;
}

class Run {
	vars: Record<string, string> = {};
	failures: string[] = [];
	/** Parallel to `failures`: where each failure was recorded. */
	failureLocs: FailureLocation[] = [];
	/** Location attributed to failures recorded right now. */
	loc: FailureLocation = { kind: "invariant" };
	marks = new Map<string, Mark>();
	background = new Map<string, Promise<unknown>>();
	/** Background steps that have settled (resolved or rejected). */
	settledBackground = new Set<string>();
	/** Background steps still in flight when a crash step began: only THEIR rejections are crash fallout. */
	killedByCrash = new Set<string>();
	declaredScripts = new Set<string>();
	/** Length of the most recent arming of each script (re-arming resets the server cursor). */
	armedLength = new Map<string, number>();
	/** Exhaustion seen after any step; the server clears it on re-arm (each spawn re-arms `default`). */
	exhaustedSeen = new Set<string>();
	/** True when the latest foreground spawn/llmTool/parallel step produced no new tool result. */
	staleLastResult = false;
	/** A `crash` step ran: background steps that reject AFTER it may legitimately do so, and the fake's crashRequested counts as handled. */
	crashed = false;
	readonly sc: Scenario;
	readonly a: Adapter;
	constructor(sc: Scenario, a: Adapter) {
		this.sc = sc;
		this.a = a;
	}

	fail(msg: string, loc: FailureLocation = this.loc): void {
		this.failures.push(msg);
		this.failureLocs.push(loc);
	}
	truncate(n: number): void {
		this.failures.length = n;
		this.failureLocs.length = n;
	}

	/** A background rejection is crash fallout only if the step was still running when a crash step began
	 *  (a rejection that settled before the crash, or of a step started after it, is a real error). */
	toleratedRejection(name: string): boolean {
		return this.killedByCrash.has(name);
	}

	private async scriptRequests(script?: string): Promise<RequestRecord[]> {
		return script === undefined ? this.a.fake.requests() : this.a.fake.requests(script);
	}

	private async capture(from: string): Promise<unknown> {
		const root = {
			lastToolResult: this.a.lastToolResult(),
			toolResults: this.a.toolResults(),
			ledger: await this.a.ledger(),
			store: await this.a.store(),
			parentSession: this.a.parentSessionHandle(),
			notifications: this.a.notifications(),
			uiPrompts: this.a.uiPrompts(),
			sessionList: await this.a.sessionList(),
			effects: await this.a.effects(),
		};
		return getPath(root, from);
	}

	/** Runs a spawn/llmTool/prompt step either in the background (registered by name) or to completion. */
	private async foreground(kind: "spawn" | "llmTool" | "prompt", background: string | undefined, exec: () => Promise<unknown>): Promise<void> {
		if (has(background)) {
			const p = exec();
			p.then(
				() => this.settledBackground.add(background),
				() => this.settledBackground.add(background),
			);
			this.background.set(background, p);
		} else {
			const before = this.a.toolResults().length;
			await exec();
			if (kind !== "prompt") {
				this.staleLastResult = this.a.toolResults().length <= before;
			}
		}
	}

	private readonly stepHandlers: Handlers<Exclude<Step, { expect: Assertion }>> = {
		spawn: async (v) => {
			const { background, ...rest } = v;
			await this.foreground("spawn", background, () => this.a.spawn(rest));
			return;
		},
		llmTool: async (v) => {
			await this.foreground("llmTool", v.background, () => this.a.callTools([{ name: v.name, args: v.args }]));
			return;
		},
		prompt: async (v) => {
			const exec = (): Promise<unknown> => (v.script !== undefined ? this.a.fake.setDefault(v.script) : Promise.resolve()).then(() => this.a.prompt(v.text));
			await this.foreground("prompt", v.background, exec);
			return;
		},
		join: async (v) => {
			const p = this.background.get(v);
			if (!p) {
				throw new Error(`join: no background step named ${v}`);
			}
			try {
				await p;
			} catch (e) {
				if (!this.toleratedRejection(v)) {
					throw e;
				}
			}
			return;
		},
		waitFor: async (v) => {
			const deadline = performance.now() + (v.timeoutMs ?? 10_000);
			for (;;) {
				const st = await this.a.fake.state();
				const wantRequests = v.requests;
				const reqs = wantRequests === undefined ? undefined : (await this.scriptRequests(v.script)).length;
				const effectSeen = v.effect === undefined || (await this.a.effects()).includes(v.effect);
				if (
					(v.openStreams === undefined || st.openStreams === v.openStreams) &&
					(wantRequests === undefined || reqs === undefined || reqs >= wantRequests) &&
					effectSeen
				) {
					return;
				}
				if (performance.now() > deadline) {
					throw new Error(`waitFor ${show(v)} timed out (openStreams=${st.openStreams}, requests=${reqs ?? "n/a"})`);
				}
				await new Promise((r) => setTimeout(r, 10));
			}
		},
		command: async (v) => {
			try {
				await this.a.command(v.name, v.args ?? "");
			} catch (e) {
				if (v.allowError !== true) {
					throw e;
				}
			}
			return;
		},
		abort: async () => {
			await this.a.abortCurrent();
			return;
		},
		outage: async (v) => {
			await this.a.fake.outage(v.mode, { status: v.status, body: v.body, ...(v.scripts ? { scripts: v.scripts } : {}) });
			return;
		},
		release: async (v) => {
			await this.a.fake.release(v?.script, v?.text);
			return;
		},
		capture: async (v) => {
			const got = await this.capture(v.from);
			// A failed capture poisons every later step: abort the scenario right away.
			if (typeof got !== "string" || got === "") {
				throw new Error(`capture ${v.var} from ${v.from}: no non-empty string value (got ${show(got)})`);
			}
			this.vars[v.var] = got;
			return;
		},
		mark: async (v) => {
			const all = await this.a.fake.requests();
			const requests: Record<string, number> = {};
			for (const r of all) {
				requests[r.script] = (requests[r.script] ?? 0) + 1;
			}
			this.marks.set(v, {
				requests,
				total: all.length,
				maxSeq: all.reduce((n, r) => Math.max(n, r.seq), 0),
				digest: await this.a.parentSessionDigest(),
				notifications: this.a.notifications().length,
			});
			return;
		},
		crash: async () => {
			this.crashed = true;
			for (const name of this.background.keys()) {
				if (!this.settledBackground.has(name)) {
					this.killedByCrash.add(name);
				}
			}
			await this.a.crash();
			return;
		},
		restart: async (v) => {
			await this.a.restart(v.reason);
			return;
		},
		newSession: async () => {
			await this.a.newSession();
			return;
		},
		switchSession: async (v) => {
			await this.a.switchSession(v.to);
			return;
		},
		setReadonly: async (v) => {
			await this.a.setReadonly(v);
			return;
		},
		setModelAvailable: async (v) => {
			await this.a.setModelAvailable(v.model, v.available);
			return;
		},
		setParentModel: async (v) => {
			await this.a.setParentModel(v);
			return;
		},
		setParentTools: async (v) => {
			await this.a.setParentTools(v);
			return;
		},
		navigateBranch: async (v) => {
			await this.a.navigateBranch(v);
			return;
		},
		deleteArtifact: async (v) => {
			await this.a.deleteArtifact(v.child);
			return;
		},
		ageArtifacts: async (v) => {
			await this.a.ageArtifacts(v.days);
			return;
		},
		parallel: async (v) => {
			if (v.some((call) => ("spawn" in call ? call.spawn.background !== undefined : call.llmTool.background !== undefined))) {
				throw new Error("parallel items cannot be `background`");
			}
			const before = this.a.toolResults().length;
			await this.a.callTools(v.map((call) => ("spawn" in call ? { name: "spawn", args: call.spawn } : { name: call.llmTool.name, args: call.llmTool.args })));
			this.staleLastResult = this.a.toolResults().length < before + v.length;
			return;
		},
	};

	private readonly assertionHandlers: Handlers<Assertion> = {
		effects: async (c) => {
			const fx = await this.a.effects();
			if (c.equals && JSON.stringify(c.equals) !== JSON.stringify(fx)) {
				this.fail(diff("effects", c.equals, fx));
			}
			for (const k of c.contains ?? []) {
				if (!fx.includes(k)) {
					this.fail(diff(`effects lack ${k}`, `contains ${k}`, fx));
				}
			}
			if (c.count !== undefined && fx.length !== c.count) {
				this.fail(diff("effects count", c.count, fx.length));
			}
			return;
		},
		ledger: async (c) => {
			const all = await this.a.ledger(c.session);
			const sel = c.child === undefined ? all : all.filter((e) => e.childId === c.child);
			const evs = sel.map((e) => (e.disposition ? `${e.event}:${e.disposition}` : e.event));
			// An expected bare event name (`failed`) also matches an observed `failed:resumeEligible`.
			const hit = (want: string, obs: string) => want === obs || (!want.includes(":") && obs.startsWith(`${want}:`));
			if (c.empty === undefined && !c.events && !c.includes) {
				this.fail("ledger: assertion checks nothing (add events/includes/empty)");
				return;
			}
			if (c.empty === true && sel.length > 0) {
				this.fail(diff("ledger must be empty", [], evs));
			}
			if (c.empty === false && sel.length === 0) {
				this.fail(diff("ledger must not be empty", "≥1 event", evs));
			}
			if (c.events !== undefined && !(c.events.length === evs.length && c.events.every((w: string, i: number) => hit(w, evs.at(i) ?? "")))) {
				this.fail(diff(`ledger events${has(c.child) ? ` for ${c.child}` : ""}`, c.events, evs));
			}
			if (c.includes !== undefined && !isSubsequence(c.includes, evs, hit)) {
				this.fail(diff(`ledger lacks ordered events${has(c.child) ? ` for ${c.child}` : ""}`, c.includes, evs));
			}
			return;
		},
		store: async (c) => {
			const all = await this.a.store();
			if ((c.child === undefined) !== (c.exists === undefined)) {
				this.fail("store: `child` and `exists` must be given together");
				return;
			}
			if (c.child !== undefined && c.exists !== undefined) {
				const found = all.some((e) => e.childId === c.child && e.exists);
				if (found !== c.exists) {
					this.fail(diff(`store: child ${c.child} exists`, c.exists, found));
				}
			}
			if (c.count !== undefined && all.length !== c.count) {
				this.fail(
					diff(
						"store entry count",
						c.count,
						all.map((e) => e.childId),
					),
				);
			}
			return;
		},
		requests: async (c) => {
			if (c.script === undefined) {
				this.fail("requests assertion needs `script` (use parentRequests for the parent)");
				return;
			}
			await this.checkRequests("requests", c, c.script);
			return;
		},
		parentRequests: async (c) => {
			await this.checkRequests("parentRequests", c, "default");
			return;
		},
		lastToolResult: (c) => {
			const r = this.a.lastToolResult();
			if (!r) {
				this.fail("lastToolResult: the parent produced no tool result");
				return;
			}
			if (this.staleLastResult) {
				this.fail("lastToolResult: the latest spawn/llmTool/parallel step produced no (or too few) tool results; refusing to judge a stale result");
				return;
			}
			if (c.isError !== undefined && r.isError !== c.isError) {
				this.fail(diff("lastToolResult.isError", c.isError, r.isError));
			}
			if (c.tag === "none" && r.tagCount !== 0) {
				this.fail(diff("lastToolResult: expected NO D7 tag line", 0, r.tagCount) + `\n    text: ${show(r.text)}`);
			} else if (c.tag === "exactlyOne" && r.tagCount !== 1) {
				this.fail(diff("lastToolResult: expected exactly one D7 tag line", 1, r.tagCount) + `\n    text: ${show(r.text)}`);
			} else if (typeof c.tag === "object") {
				if (r.tagCount !== 1 || !r.tag) {
					this.fail(diff("lastToolResult: expected exactly one D7 tag line", 1, r.tagCount) + `\n    text: ${show(r.text)}`);
				} else if (r.tag.disposition !== c.tag.disposition || r.tag.childId !== c.tag.childId) {
					this.fail(diff("lastToolResult.tag", c.tag, r.tag));
				} else if (c.tag.ownLine === true && !r.text.split("\n").includes(`[spawn disposition=${r.tag.disposition} child=${r.tag.childId}]`)) {
					this.fail(diff("lastToolResult: D7 tag must occupy its own line", "tag on its own line", r.text));
				}
			}
			for (const s of list(c.contains)) {
				if (!r.text.includes(s)) {
					this.fail(diff("lastToolResult lacks text", s, r.text));
				}
			}
			for (const s of list(c.notContains)) {
				if (r.text.includes(s)) {
					this.fail(diff("lastToolResult must not contain", s, r.text));
				}
			}
			if (c.matches !== undefined && !new RegExp(c.matches).test(r.text)) {
				this.fail(diff("lastToolResult does not match", `/${c.matches}/`, r.text));
			}
			if (c.notMatches !== undefined && new RegExp(c.notMatches).exec(r.text) !== null) {
				this.fail(diff("lastToolResult must not match", `not /${c.notMatches}/`, r.text));
			}
			if (c.maxLength !== undefined && r.text.length > c.maxLength) {
				this.fail(diff("lastToolResult length", `<= ${c.maxLength}`, r.text.length));
			}
			return;
		},
		toolResults: async (c) => {
			const settled = async (name: string): Promise<ToolResultObs[]> => {
				const p = this.background.get(name);
				if (!p) {
					throw new Error(`toolResults: no background step named ${name}`);
				}
				try {
					const result: unknown = await p;
					if (!isArray(result)) {
						throw new Error(`toolResults: background step ${name} produced no tool results`);
					}
					return trusted<ToolResultObs[]>(result);
				} catch (e) {
					if (this.toleratedRejection(name)) {
						return [];
					}
					throw e;
				}
			};
			const rs = c.of === "all" ? this.a.toolResults() : await settled(c.of);
			const matches = (result: ToolResultObs, query: ToolResultMatch) =>
				(query.isError === undefined || result.isError === query.isError) &&
				list(query.contains).every((text) => result.text.includes(text)) &&
				(query.tag === undefined || (query.tag === "none" ? result.tagCount === 0 : result.tagCount === 1));
			if (c.count !== undefined && rs.length !== c.count) {
				this.fail(diff("toolResults count", c.count, rs.length));
			}
			const each = c.each;
			if (each !== undefined && rs.length === 0) {
				this.fail("toolResults each: no tool results to check (vacuous)");
			}
			if (each !== undefined && !rs.every((result) => matches(result, each))) {
				this.fail(diff("toolResults each", each, rs));
			}
			const any = c.any;
			if (any !== undefined && !rs.some((result) => matches(result, any))) {
				this.fail(diff("toolResults any", any, rs));
			}
			return;
		},
		sessionList: async (c) => {
			const ss = await this.a.sessionList();
			if ((c.child === undefined) !== (c.absent === undefined)) {
				this.fail("sessionList: `child` and `absent` must be given together");
				return;
			}
			if (c.child === undefined && c.count === undefined) {
				this.fail("sessionList: assertion checks nothing");
				return;
			}
			if (c.child !== undefined && c.absent !== undefined && ss.some((s) => s.id === c.child) !== !c.absent) {
				this.fail(diff("sessionList child presence", !c.absent, ss));
			}
			if (c.count !== undefined && ss.length !== c.count) {
				this.fail(diff("sessionList count", c.count, ss.length));
			}
			return;
		},
		stdio: (c) => {
			const s = this.a.stdio();
			if (c.empty && (s.stdout || s.stderr)) {
				this.fail(diff("stdio must be empty", { stdout: "", stderr: "" }, s));
			}
			return;
		},
		notifications: (c) => {
			// ctx.ui.notify without a bound UI is pi's no-op: nothing is observable, so the assertion would be vacuous.
			if (this.sc.given?.ui?.present === false) {
				throw new Error(
					"notifications assertion is unobservable with given.ui.present=false (pi's headless notify is a no-op); use ui.present=true or assert via tool results/ledger",
				);
			}
			// `since: <mark>` → only notifications emitted after the mark (e.g. the report of a restart, not pre-crash noise).
			const m = c.since === undefined ? undefined : this.marks.get(c.since);
			if (c.since !== undefined && !m) {
				this.fail(`notifications: no mark named ${c.since}`);
				return;
			}
			if (c.since !== undefined && Object.keys(c).length === 1) {
				this.fail("notifications: assertion checks nothing (add none/count/contains)");
				return;
			}
			const ns = this.a.notifications().slice(m?.notifications ?? 0);
			const label = has(c.since) ? ` since ${c.since}` : "";
			if (c.none === true && ns.length > 0) {
				this.fail(diff(`notifications${label} must be empty`, [], ns));
			}
			if (c.count !== undefined && ns.length !== c.count) {
				this.fail(diff(`notification count${label}`, c.count, ns));
			}
			for (const want of c.contains ?? []) {
				if (!ns.some((n) => n.text.includes(want.text) && (want.level === undefined || n.level === want.level))) {
					this.fail(diff(`notification missing${label}`, want, ns));
				}
			}
			return;
		},
		uiPrompts: (c) => {
			const ps = this.a.uiPrompts();
			const matches = (prompt: UiPromptObs, query: NonNullable<UiPromptsCheck["each"]>) =>
				(query.titleContains === undefined || prompt.title.includes(query.titleContains)) &&
				(query.messageContains === undefined || prompt.message.includes(query.messageContains));
			if (c.count !== undefined && ps.length !== c.count) {
				this.fail(diff("UI prompt (confirm) count", c.count, ps));
			}
			const each = c.each;
			const any = c.any;
			if (each !== undefined && ps.length === 0) {
				this.fail("UI prompts each: no prompts to check (vacuous)");
			}
			if (each !== undefined && !ps.every((prompt) => matches(prompt, each))) {
				this.fail(diff("UI prompts each", each, ps));
			}
			if (any !== undefined && !ps.some((prompt) => matches(prompt, any))) {
				this.fail(diff("UI prompts any", any, ps));
			}
			return;
		},
		parentSessionDigest: async (c) => {
			const m = this.marks.get(c.unchangedSince);
			if (!m) {
				this.fail(`parentSessionDigest: no mark named ${c.unchangedSince}`);
				return;
			}
			const now = await this.a.parentSessionDigest();
			if (now !== m.digest) {
				this.fail(diff(`parent session changed since mark ${c.unchangedSince}`, m.digest, now));
			}
			return;
		},
		anyOf: async (c) => {
			const prior = this.failures.length;
			const alternatives: string[][] = [];
			for (const branch of c) {
				this.truncate(prior);
				for (const nested of branch) {
					await this.assertion(nested);
				}
				alternatives.push(this.failures.slice(prior));
				if (this.failures.length === prior) {
					return;
				}
			}
			this.truncate(prior);
			this.fail(`anyOf: no alternative passed:\n${alternatives.map((failures, i) => `  alternative ${i + 1}: ${failures.join("; ")}`).join("\n")}`);
			return;
		},
		peakConcurrency: async (c) => {
			const peak = (await this.a.fake.state()).peakInflight;
			if (peak < c.atLeast) {
				this.fail(diff("peak concurrent fake-LLM requests", `>= ${c.atLeast}`, peak));
			}
		},
		noRequests: async (c) => {
			const all = await this.a.fake.requests();
			// script omitted → ANY kind of request (parent default script and every child script).
			const m = c.since === undefined ? undefined : this.marks.get(c.since);
			if (c.since !== undefined && !m) {
				this.fail(`noRequests: no mark named ${c.since}`);
				return;
			}
			const sel = all.filter((r) => (c.script === undefined || r.script === c.script) && (!m || r.seq > m.maxSeq));
			if (sel.length > 0) {
				this.fail(
					diff(
						`noRequests${has(c.script) ? `[${c.script}]` : " (any script, parent included)"}${has(c.since) ? ` since ${c.since}` : ""}`,
						0,
						sel.map((r) => `#${r.seq}:${r.script}`),
					),
				);
			}
			return;
		},
	};

	async step(raw: Step): Promise<void> {
		// `expect` substitutes inside assertion(); substituting here too would double-expand `$$`.
		if ("expect" in raw) {
			await this.assertion(raw.expect);
			return;
		}
		const { kind, value } = entry(substitute(raw, this.vars));
		// The handler map is keyed by kind, so the handler for `kind` accepts exactly this `value`.
		const handler = Object.hasOwn(this.stepHandlers, kind)
			? trusted<((v: unknown) => Promise<void> | void) | undefined>(Reflect.get(this.stepHandlers, kind))
			: undefined;
		if (handler === undefined) {
			throw new Error(`unknown step kind ${kind}`);
		}
		await handler(value);
	}

	private checkRequestContent(label: string, r: RequestRecord, c: RequestCheck): void {
		const lastUser = r.lastUserText;
		for (const s of list(c.lastUserContains)) {
			if (!lastUser.includes(s)) {
				this.fail(diff(`${label}: last user message lacks text`, s, lastUser));
			}
		}
		for (const s of list(c.lastUserNotContains)) {
			if (lastUser.includes(s)) {
				this.fail(diff(`${label}: last user message must not contain`, s, lastUser));
			}
		}
		const toolTexts = r.messages.filter((m) => m.role === "tool").map((m) => m.text ?? "");
		for (const s of list(c.toolResultContains)) {
			if (!toolTexts.some((t) => t.includes(s))) {
				this.fail(diff(`${label}: no tool result contains`, s, toolTexts));
			}
		}
		if (c.model !== undefined && r.model !== c.model) {
			this.fail(diff(`${label}: model`, c.model, r.model));
		}
		if (c.reasoningEffort !== undefined && r.reasoningEffort !== c.reasoningEffort) {
			this.fail(diff(`${label}: reasoningEffort`, c.reasoningEffort, r.reasoningEffort));
		}
		for (const t of c.toolsInclude ?? []) {
			if (!r.tools.includes(t)) {
				this.fail(diff(`${label}: tool list lacks ${t}`, t, r.tools));
			}
		}
		for (const t of c.toolsExclude ?? []) {
			if (r.tools.includes(t)) {
				this.fail(diff(`${label}: tool list must not include ${t}`, `no ${t}`, r.tools));
			}
		}
	}

	private async checkRequests(label: string, c: RequestCheck, script: string | undefined): Promise<void> {
		let reqs = await this.scriptRequests(script);
		if (c.since !== undefined) {
			const m = this.marks.get(c.since);
			if (!m) {
				this.fail(`${label}: no mark named ${c.since}`);
				return;
			}
			reqs = reqs.filter((r) => r.seq > m.maxSeq);
		}
		if (c.count !== undefined && reqs.length !== c.count) {
			this.fail(diff(`${label}${has(script) ? `[${script}]` : ""}: request count`, c.count, reqs.length));
		}
		const wantsContent =
			present(c.lastUserContains) ||
			present(c.lastUserNotContains) ||
			present(c.toolResultContains) ||
			present(c.anyMessage) ||
			present(c.noMessage) ||
			c.model !== undefined ||
			c.reasoningEffort !== undefined ||
			present(c.toolsInclude) ||
			present(c.toolsExclude);
		if (!wantsContent) {
			if (c.count === undefined) {
				this.fail(`${label}: assertion checks nothing (add count or a content check)`);
			}
			return;
		}
		const r = reqs.at(c.index ?? -1);
		if (!r) {
			this.fail(`${label}: no request at index ${c.index ?? -1} (have ${reqs.length})`);
			return;
		}
		this.checkRequestContent(`${label}[#${r.seq}]`, r, c);
		const messageMatches = (message: RequestRecord["messages"][number], query: NonNullable<RequestCheck["anyMessage"]>) =>
			(query.role === undefined || message.role === query.role) &&
			(query.contains === undefined || (message.text ?? "").includes(query.contains)) &&
			(query.matches === undefined || new RegExp(query.matches).test(message.text ?? ""));
		const anyQuery = c.anyMessage;
		const noQuery = c.noMessage;
		if (anyQuery !== undefined && !reqs.some((request) => request.messages.some((m) => messageMatches(m, anyQuery)))) {
			this.fail(
				diff(
					`${label}: no message matches`,
					c.anyMessage,
					reqs.map((x) => x.messages),
				),
			);
		}
		if (noQuery !== undefined && reqs.some((request) => request.messages.some((m) => messageMatches(m, noQuery)))) {
			this.fail(
				diff(
					`${label}: forbidden message matches`,
					c.noMessage,
					reqs.map((x) => x.messages),
				),
			);
		}
	}

	async assertion(raw: Assertion): Promise<void> {
		const { kind, value } = entry(substitute(raw, this.vars));
		// The handler map is keyed by kind, so the handler for `kind` accepts exactly this `value`.
		const handler = Object.hasOwn(this.assertionHandlers, kind)
			? trusted<((v: unknown) => Promise<void> | void) | undefined>(Reflect.get(this.assertionHandlers, kind))
			: undefined;
		if (handler === undefined) {
			throw new Error(`unknown assertion kind ${kind}`);
		}
		await handler(value);
	}
}

export interface RunOptions {
	createAdapter?: AdapterFactory;
	/** Mutant switch (test-only contract, see adapter.ts SPAWN_MUTANT_ENV). string = set during the run, null = force-unset
	 *  (baseline hygiene), undefined = leave the process environment untouched. The previous value is restored afterwards. */
	mutant?: string | null;
}

async function runInside(sc: Scenario, adapter: Adapter, run: Run): Promise<void> {
	const given = sc.given ?? {};
	await adapter.start({ given });
	for (const [name, steps] of Object.entries(given.scripts ?? {})) {
		run.declaredScripts.add(name);
		run.armedLength.set(name, steps.length);
		await adapter.fake.arm(name, steps);
	}
	for (const [i, step] of sc.when.entries()) {
		run.loc = "expect" in step ? { kind: "assertion", phase: "when", index: i } : { kind: "step", phase: "when", index: i };
		await run.step(step);
		for (const e of (await adapter.fake.state()).exhausted) {
			run.exhaustedSeen.add(e);
		}
	}
	// Let background work settle before judging: unjoined background steps are a scenario bug.
	run.loc = { kind: "invariant" };
	for (const [name, p] of run.background) {
		const settled = await Promise.race([
			p.then(
				() => true,
				(e: unknown) => {
					if (!run.toleratedRejection(name)) {
						run.fail(`background step ${name} rejected and was never joined: ${e instanceof Error ? e.message : String(e)}`);
					}
					return true;
				},
			),
			new Promise<boolean>((r) =>
				setTimeout(() => {
					r(false);
				}, 100),
			),
		]);
		if (!settled) {
			run.fail(`background step ${name} was never joined and is still running`);
		}
	}
	for (const [i, a] of sc.then.entries()) {
		run.loc = { kind: "assertion", phase: "then", index: i };
		await run.assertion(a);
	}
	// Global invariants.
	run.loc = { kind: "invariant" };
	const st = await adapter.fake.state();
	for (const e of st.exhausted) {
		run.exhaustedSeen.add(e);
	}
	if (run.exhaustedSeen.size) {
		run.fail(`fake LLM script exhausted (unexpected extra request): ${show([...run.exhaustedSeen])}`);
	}
	if (st.crashRequested && !run.crashed) {
		run.fail("fake LLM requested a parent crash (crashParent step) that the scenario did not handle");
	}
	const allow = new Set(given.allowUnconsumed ?? []);
	for (const name of run.declaredScripts) {
		if (allow.has(name)) {
			continue;
		}
		const total = run.armedLength.get(name);
		const used = st.cursors[name] ?? 0;
		if (total !== undefined && used < total) {
			run.fail(
				diff(`script ${name} left unconsumed steps (the feature did not make the requests the scenario scripts)`, `${total} requests`, `${used} requests`),
			);
		}
	}
}

/** True while a mutant-managed runScenario is in flight (the switch lives in the shared process env). */
let mutantRunActive = false;

export async function runScenario(sc: Scenario, opts: RunOptions = {}): Promise<ScenarioResult> {
	const started = performance.now();
	let run: Run | undefined;
	const done = (status: Status, failures: string[], skipReason?: string, firstFailure?: FailureLocation): ScenarioResult => {
		const first = firstFailure ?? (failures.length ? (run?.failureLocs[0] ?? { kind: "error" as const }) : undefined);
		return {
			id: sc.id,
			status,
			failures,
			...(has(skipReason) ? { skipReason } : {}),
			...(first ? { firstFailure: first } : {}),
			durationMs: performance.now() - started,
		};
	};
	const factory = opts.createAdapter ?? defaultAdapterFactory;
	// The switch lives in the shared process env: two overlapping mutant-managed runs would clobber each other's value
	// (and the restore order). The gate runs scenarios serially; refuse concurrent use loudly instead of mis-attributing.
	if (opts.mutant !== undefined && mutantRunActive) {
		throw new Error("runScenario({ mutant }) is not reentrant: another mutant-managed run is in progress (run mutant scenarios serially)");
	}
	if (opts.mutant === undefined) {
		return runScenarioInner(sc, factory, done, (createdRun) => {
			run = createdRun;
		});
	}
	mutantRunActive = true;
	try {
		return await withEnv(SPAWN_MUTANT_ENV, opts.mutant ?? undefined, () =>
			runScenarioInner(sc, factory, done, (createdRun) => {
				run = createdRun;
			}),
		);
	} finally {
		mutantRunActive = false;
	}
}

/** Runs `fn` with `process.env[key]` set to `value` (undefined = unset), restoring the previous state afterwards. */
async function withEnv<T>(key: string, value: string | undefined, fn: () => Promise<T>): Promise<T> {
	const had = Object.prototype.hasOwnProperty.call(process.env, key);
	const prev = process.env[key];
	if (value === undefined) {
		Reflect.deleteProperty(process.env, key);
	} else {
		process.env[key] = value;
	}
	try {
		return await fn();
	} finally {
		if (had) {
			process.env[key] = prev;
		} else {
			Reflect.deleteProperty(process.env, key);
		}
	}
}

async function runScenarioInner(
	sc: Scenario,
	factory: AdapterFactory,
	done: (status: Status, failures: string[], skipReason?: string, firstFailure?: FailureLocation) => ScenarioResult,
	setRun: (run: Run) => void,
): Promise<ScenarioResult> {
	const invalid = await validateScenarioValue(sc);
	if (invalid.length) {
		return done(
			"fail",
			invalid.map((e) => `invalid scenario: ${e}`),
			undefined,
			{ kind: "error" },
		);
	}
	const dir = await mkdtemp(join(tmpdir(), "pi-schematic-conformance-"));
	const adapter = factory({ dir });
	const tier = sc.tier ?? "core";
	if (!adapter.tiers.includes(tier)) {
		await rm(dir, { recursive: true, force: true });
		return tier === "host"
			? done("skip", [], `tier "${tier}" is not supported by adapter ${adapter.name}`)
			: done("fail", [`core scenario requires adapter support: ${adapter.name}`]);
	}
	const run = new Run(sc, adapter);
	setRun(run);
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const timeoutMs = sc.timeoutMs ?? adapter.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
		await Promise.race([
			runInside(sc, adapter, run),
			new Promise<never>((_, rej) => {
				timer = setTimeout(() => {
					rej(new Error(`scenario timed out after ${timeoutMs} ms`));
				}, timeoutMs);
			}),
		]);
		return done(run.failures.length ? "fail" : "pass", run.failures);
	} catch (e) {
		if (e instanceof UnsupportedByAdapter && (tier === "host" || adapter.skipUnsupported === true)) {
			return done("skip", [], `unsupported by adapter ${adapter.name}: ${e.message}`);
		}
		run.fail(`scenario aborted: ${e instanceof Error ? (e.stack ?? String(e)) : String(e)}`, { kind: "error" });
		return done("fail", run.failures);
	} finally {
		if (timer) {
			clearTimeout(timer);
		}
		// Always abort/reset before disposal: a timeout must not leave a hanging request behind.
		try {
			await adapter.abortCurrent();
		} catch {
			/* best effort */
		}
		try {
			await adapter.fake.reset();
		} catch {
			/* best effort */
		}
		try {
			await adapter.stop();
		} catch {
			/* adapter teardown is best effort */
		}
		await rm(dir, { recursive: true, force: true });
	}
}

export function formatResults(results: ScenarioResult[]): string {
	return results
		.map(
			(r) =>
				`${r.status.toUpperCase().padEnd(4)} ${r.id}${has(r.skipReason) ? ` — ${r.skipReason}` : ""}${r.failures.length ? `\n  - ${r.failures.join("\n  - ")}` : ""}`,
		)
		.join("\n");
}
