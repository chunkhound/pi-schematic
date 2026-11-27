// Mutant gate (04-test-plan §8). Pure logic + injectable runner so the gate itself is regression-tested (runner.test.ts).
// Contract: see mutants.yaml header. A mutant is "killed" by a killer scenario only when
//   (1) the killer PASSES at baseline (no mutant), and
//   (2) with PI_SCHEMATIC_SPAWN_MUTANT=Mx its FIRST failure is an assertion annotated `# kills Mx:` in the scenario file.
import { readFile } from "node:fs/promises";
import { LineCounter, isMap, isNode, isScalar, isSeq, parseDocument } from "yaml";
import type { FailureLocation, LoadedScenario, ScenarioResult } from "./runner.js";
import type { MutantDef } from "./runner.js";
import type { Scenario } from "./types.js";

interface KillSite {
	phase: "when" | "then";
	index: number;
	line: number;
}
export type KillAnnotations = Map<string, KillSite[]>;

const KILLS_RE = /^\s*#\s*kills\s+(M\d+)\s*:/;
/** `- expect: {...}  # kills Mx:` — trailing annotations are rejected (ambiguous placement). */
const INLINE_KILLS_RE = /\S.*\s#\s*kills\s+(M\d+)\s*:/;

/** Maps each `# kills Mx:` comment line to the NEXT `then` assertion / `when` expect step (by source line, via the YAML CST).
 *  The comment must sit on its own line, inside the `when:`/`then:` block, between items (not inside a multi-line item,
 *  not trailing an item, not after the last item): anything else is a static error, never a silent re-attribution. */
export function parseKillAnnotations(source: string): { annotations: KillAnnotations; errors: string[] } {
	const errors: string[] = [];
	const annotations: KillAnnotations = new Map();
	const lc = new LineCounter();
	const doc = parseDocument(source, { lineCounter: lc });
	if (doc.errors.length > 0) {
		return { annotations, errors: [`YAML parse error: ${doc.errors[0].message}`] };
	}
	const items: (KillSite & { isAssertion: boolean; endLine: number })[] = [];
	const keyLine: Record<string, number> = {};
	if (isMap(doc.contents)) {
		for (const phase of ["when", "then"] as const) {
			const pair = doc.contents.items.find((p) => isScalar(p.key) && String(p.key.value) === phase);
			const keyStart = pair !== undefined && isScalar(pair.key) ? pair.key.range[0] : undefined;
			if (typeof keyStart === "number") {
				keyLine[phase] = lc.linePos(keyStart).line;
			}
			const seq = doc.contents.get(phase, true);
			if (!isSeq(seq)) {
				continue;
			}
			seq.items.forEach((item: unknown, index: number) => {
				const [off, , end] = (isNode(item) ? item.range : undefined) ?? [];
				if (typeof off !== "number" || typeof end !== "number") {
					return;
				}
				const first = isMap(item) && item.items.length === 1 ? item.items[0] : undefined;
				const isAssertion = phase === "then" || (first !== undefined && isScalar(first.key) && String(first.key.value) === "expect");
				const e = lc.linePos(end);
				// Last line that belongs to the item (an end offset at column 1 is the start of the following line).
				items.push({ phase, index, line: lc.linePos(off).line, endLine: e.col === 1 ? e.line - 1 : e.line, isAssertion });
			});
		}
	}
	source.split("\n").forEach((text, i) => {
		const line = i + 1;
		const inline = KILLS_RE.test(text) ? null : INLINE_KILLS_RE.exec(text);
		if (inline !== null) {
			errors.push(`line ${line}: trailing \`# kills ${inline[1]}:\` annotation; put it on its own line directly above the assertion`);
			return;
		}
		const m = KILLS_RE.exec(text);
		if (m === null) {
			return;
		}
		const mid = m[1];
		const inside = items.find((it) => it.line < line && line <= it.endLine);
		if (inside) {
			errors.push(
				`line ${line}: \`# kills ${mid}:\` sits inside ${inside.phase}[${String(inside.index)}] (lines ${inside.line}-${inside.endLine}); put it on its own line directly above the \`- \` item`,
			);
			return;
		}
		const next = items
			.filter((it) => it.line > line)
			.sort((a, b) => a.line - b.line)
			.at(0);
		if (next === undefined) {
			errors.push(`line ${line}: \`# kills ${mid}:\` is not followed by any when/then item`);
			return;
		}
		if (line <= (keyLine[next.phase] ?? Infinity)) {
			errors.push(
				`line ${line}: \`# kills ${mid}:\` is outside the \`${next.phase}:\` block (next item ${next.phase}[${String(next.index)}] is in a later section)`,
			);
			return;
		}
		if (!next.isAssertion) {
			errors.push(`line ${line}: \`# kills ${mid}:\` is followed by a non-assertion step (${next.phase}[${String(next.index)}], line ${String(next.line)})`);
			return;
		}
		const list = annotations.get(mid) ?? [];
		list.push({ phase: next.phase, index: next.index, line: next.line });
		annotations.set(mid, list);
	});
	return { annotations, errors };
}

export interface GateInput {
	mutants: MutantDef[];
	loaded: LoadedScenario[];
	/** Scenario source reader (injectable). */
	readSource?: (file: string) => Promise<string>;
}
export interface Prepared {
	errors: string[];
	scenarios: Map<string, Scenario>;
	sites: Map<string, KillAnnotations>;
}

/** Static checks: every mutant has >=2 killers, killers exist, and each killer has a `# kills Mx:` annotation for it. */
export async function prepareGate(input: GateInput): Promise<Prepared> {
	const read = input.readSource ?? ((f: string) => readFile(f, "utf8"));
	const errors: string[] = [];
	// An empty gate must never look green (e.g. a MUTANTS_ONLY typo or an emptied mutants.yaml).
	if (input.mutants.length === 0) {
		errors.push("no mutants to check (mutants.yaml empty or filtered away)");
	}
	for (const m of input.mutants) {
		if (/^M\d+$/.exec(m.id) === null) {
			errors.push(`${m.id}: mutant ids must be M<number>`);
		}
	}
	const scenarios = new Map<string, Scenario>();
	const fileOf = new Map<string, string>();
	for (const l of input.loaded) {
		if (l.scenario === undefined) {
			errors.push(`scenario file ${l.file} is invalid: ${l.errors.join("; ")}`);
			continue;
		}
		scenarios.set(l.scenario.id, l.scenario);
		fileOf.set(l.scenario.id, l.file);
	}
	const sites = new Map<string, KillAnnotations>();
	const siteFor = async (file: string): Promise<KillAnnotations> => {
		if (!sites.has(file)) {
			const p = parseKillAnnotations(await read(file));
			errors.push(...p.errors.map((e) => `${file}: ${e}`));
			sites.set(file, p.annotations);
		}
		return sites.get(file) ?? new Map();
	};
	for (const m of input.mutants) {
		if (new Set(m.scenarios).size !== m.scenarios.length) {
			errors.push(`${m.id}: duplicate killer scenario ids ${m.scenarios.join(", ")}`);
		}
		if (new Set(m.scenarios).size < 2) {
			errors.push(`${m.id}: needs at least 2 distinct killer scenarios, has ${new Set(m.scenarios).size}`);
		}
		for (const k of m.scenarios) {
			if (!scenarios.has(k)) {
				errors.push(`${m.id}: killer ${k} is not a known scenario id`);
				continue;
			}
			const ann = await siteFor(fileOf.get(k) ?? "");
			if ((ann.get(m.id)?.length ?? 0) === 0) {
				errors.push(`${m.id}: killer ${k} has no \`# kills ${m.id}:\` annotation on an assertion`);
			}
		}
	}
	// The reverse direction: a `# kills Mx:` annotation in a file none of whose scenarios is mapped to Mx would be silently
	// ignored (stale mapping). Only mutants under test are checked, so MUTANTS_ONLY filtering stays usable.
	const mappedFiles = new Map(input.mutants.map((m) => [m.id, new Set(m.scenarios.map((k) => fileOf.get(k)))]));
	for (const file of new Set(fileOf.values())) {
		for (const [mid, list] of await siteFor(file)) {
			if (mappedFiles.get(mid)?.has(file) === false) {
				errors.push(`${file}: \`# kills ${mid}:\` (above line ${String(list.at(0)?.line)}) but no scenario of this file is mapped to ${mid} in mutants.yaml`);
			}
		}
	}
	return { errors, scenarios, sites: new Map([...fileOf].map(([id, f]) => [id, sites.get(f) ?? new Map<string, KillSite[]>()])) };
}

type KillerVerdict = "killed" | "accident" | "survived" | "not-yet-meaningful";
interface KillerReport {
	scenario: string;
	verdict: KillerVerdict;
	detail: string;
}
type MutantVerdict = "killed" | "survived" | "accident-only" | "not-yet-meaningful";
interface MutantReport {
	id: string;
	verdict: MutantVerdict;
	killers: KillerReport[];
}
type GateStatus = "pass" | "fail" | "not-yet-meaningful";
export interface GateReport {
	status: GateStatus;
	staticErrors: string[];
	mutants: MutantReport[];
}

const describeLoc = (l: FailureLocation | undefined) => (l ? `${l.kind}${l.phase ? ` ${l.phase}[${String(l.index)}]` : ""}` : "none");
const firstLine = (r: ScenarioResult) => (r.failures[0] ?? "").split("\n").at(0)?.slice(0, 100) ?? "";

export type RunFn = (scenario: Scenario, mutant: string | null) => Promise<ScenarioResult>;

export async function runGate(input: GateInput, run: RunFn): Promise<GateReport> {
	const prep = await prepareGate(input);
	if (prep.errors.length) {
		return { status: "fail", staticErrors: prep.errors, mutants: [] };
	}
	const baseline = new Map<string, ScenarioResult>();
	const getScenario = (id: string): Scenario => {
		const sc = prep.scenarios.get(id);
		if (sc === undefined) {
			throw new Error(`unknown scenario ${id}`);
		}
		return sc;
	};
	const base = async (id: string) => {
		if (!baseline.has(id)) {
			baseline.set(id, await run(getScenario(id), null));
		}
		return baseline.get(id) ?? (await run(getScenario(id), null));
	};
	const mutants: MutantReport[] = [];
	for (const m of input.mutants) {
		const killers: KillerReport[] = [];
		for (const k of m.scenarios) {
			const b = await base(k);
			if (b.status !== "pass") {
				killers.push({
					scenario: k,
					verdict: "not-yet-meaningful",
					detail: `baseline ${b.status}${b.skipReason !== undefined && b.skipReason !== "" ? ` (${b.skipReason})` : ""}: ${firstLine(b)}`,
				});
				continue;
			}
			const r = await run(getScenario(k), m.id);
			if (r.status === "pass") {
				killers.push({ scenario: k, verdict: "survived", detail: "passed with the mutant active" });
				continue;
			}
			if (r.status === "skip") {
				killers.push({ scenario: k, verdict: "not-yet-meaningful", detail: `skipped under mutant: ${r.skipReason ?? ""}` });
				continue;
			}
			const f = r.firstFailure;
			const tagged = prep.sites.get(k)?.get(m.id) ?? [];
			const hit = f?.kind === "assertion" && tagged.some((t) => t.phase === f.phase && t.index === f.index);
			killers.push(
				hit
					? { scenario: k, verdict: "killed", detail: `first failure at tagged ${String(f.phase)}[${String(f.index)}]` }
					: {
							scenario: k,
							verdict: "accident",
							detail: `first failure at ${describeLoc(f)} (tagged: ${tagged.map((t) => `${t.phase}[${String(t.index)}]`).join(",")}): ${firstLine(r)}`,
						},
			);
		}
		const has = (v: KillerVerdict) => killers.some((k) => k.verdict === v);
		// Pre-implementation a baseline-passing killer can be vacuous (feature absent, e.g. I3's `noRequests`), so it
		// "survives" every mutant: survivors/accidents are judged only once every killer has a passing baseline.
		const verdict: MutantVerdict = has("killed") ? "killed" : has("not-yet-meaningful") ? "not-yet-meaningful" : has("survived") ? "survived" : "accident-only";
		mutants.push({ id: m.id, verdict, killers });
	}
	// Decision (P5 review): a baseline-passing killer that survived beside a red-baseline killer stays "not-yet-meaningful",
	// not "survived": killer sets may be partial (M19's D1–D3 each cover one disposition; only D5 covers all), so a single
	// passing killer does not prove survival. It cannot hide: such survivors are printed, and once any mutant is killed
	// gateExitCode keeps not-yet-meaningful at exit 2 even with MUTANTS_ALLOW_PREIMPL.
	const bad = mutants.some((m) => m.verdict === "survived" || m.verdict === "accident-only");
	const nym = mutants.some((m) => m.verdict === "not-yet-meaningful");
	return { status: bad ? "fail" : nym ? "not-yet-meaningful" : "pass", staticErrors: [], mutants };
}

/** Exit codes: 0 = gate passed; 1 = gate failed; 2 = not yet meaningful.
 *  allowPreimpl turns 2 into 0 ONLY in the pure pre-implementation state (no mutant killed at all): once any mutant is
 *  killed the implementation exists, so a remaining not-yet-meaningful mutant (red baseline) stays non-zero even if the
 *  flag was left on in CI — it can never hide a survivor sitting beside a vacuous killer. */
export function gateExitCode(r: GateReport, allowPreimpl: boolean): number {
	if (r.status === "pass") {
		return 0;
	}
	if (r.status === "not-yet-meaningful") {
		return allowPreimpl && !r.mutants.some((m) => m.verdict === "killed") ? 0 : 2;
	}
	return 1;
}

export function formatGate(r: GateReport): string {
	const out: string[] = [];
	for (const e of r.staticErrors) {
		out.push(`STATIC ERROR ${e}`);
	}
	for (const m of r.mutants) {
		out.push(`${m.verdict.toUpperCase().padEnd(19)} ${m.id.padEnd(4)} ${m.killers.map((k) => `${k.scenario}:${k.verdict}`).join("  ")}`);
		// For not-yet-meaningful mutants, still surface survivors/accidents (judged for real once every baseline passes).
		for (const k of m.killers) {
			if (k.verdict !== "killed" && (m.verdict !== "not-yet-meaningful" || k.verdict !== "not-yet-meaningful")) {
				out.push(`    ${k.scenario} ${k.verdict}: ${k.detail}`);
			}
		}
	}
	const count = (v: MutantVerdict) => r.mutants.filter((m) => m.verdict === v).length;
	out.push(
		`mutants: ${r.mutants.length}  killed=${count("killed")} survived=${count("survived")} accident-only=${count("accident-only")} not-yet-meaningful=${count("not-yet-meaningful")}  static-errors=${r.staticErrors.length}`,
	);
	out.push(
		`GATE: ${r.status === "not-yet-meaningful" ? "NOT YET MEANINGFUL (no mutant was killed by a passing baseline killer — this is NOT a pass)" : r.status.toUpperCase()}`,
	);
	return out.join("\n");
}
