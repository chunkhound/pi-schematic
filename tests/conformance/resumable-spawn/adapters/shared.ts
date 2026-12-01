// Helpers shared by the in-process and host adapters: the observation base class, agent-dir config writing,
// ledger folding, store scanning, digests and an HTTP-only fake-LLM control. Harness-only: lives under tests/.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager, type SessionInfo } from "@earendil-works/pi-coding-agent";
import type { FakeLlmState, RequestRecord, StepInput } from "../../../fake-llm/server.js";
import {
	SPAWN_LEDGER_CUSTOM_TYPE,
	SPAWN_STORE_DIRNAME,
	type FakeLlmControl,
	type LedgerObs,
	type NotificationObs,
	type SessionListObs,
	type StoreObs,
	type ToolResultObs,
	type UiPromptObs,
} from "../adapter.js";
import { isRecord, trusted } from "../guards.js";
import type { Disposition, Given, OutageMode, SpawnArgs } from "../types.js";

const EFFECT_PROBE = fileURLToPath(new URL("../probes/effect-probe.ts", import.meta.url));

/** The parent's active tools when a scenario names none: spawn plus the effect probe's tools. */
const DEFAULT_PARENT_TOOLS: readonly string[] = ["spawn", "effect", "hasui", "write"];

export type ConfirmAnswer = "yes" | "no" | "none";
export interface ToolCall {
	name: string;
	args?: Record<string, unknown>;
}

/**
 * State and observations both adapters share: the scenario directory layout, the recorded tool results,
 * notifications and UI prompts, and the reads of the effect log, ledger, store and session list. An adapter
 * supplies how a parent turn runs, how a command runs and which parent session file is active.
 */
export abstract class BaseAdapter {
	readonly fake = new HttpFakeControl();
	protected readonly dir: string;
	protected readonly agentDir: string;
	protected readonly cwd: string;
	protected readonly sessionDir: string;
	protected readonly notes: NotificationObs[] = [];
	protected readonly prompts: UiPromptObs[] = [];
	protected readonly results: ToolResultObs[] = [];
	protected confirmAnswer: ConfirmAnswer = "none";
	protected persisted = true;
	protected availability: Record<string, boolean | undefined> = {};
	protected parentTools: string[] = [...DEFAULT_PARENT_TOOLS];
	/** Set by steps that end the parent turn on purpose (abort, /new, session switch): its error is expected. */
	protected abortRequested = false;
	private readonlyOn = false;

	constructor(dir: string) {
		this.dir = dir;
		this.agentDir = join(dir, "agent");
		this.cwd = join(dir, "project");
		this.sessionDir = join(dir, "sessions");
	}

	abstract command(name: string, args: string): Promise<void>;
	abstract parentSessionHandle(): string | undefined;
	/** Runs one parent turn on the currently armed default script and returns its new tool results. */
	protected abstract parentTurn(text: string): Promise<ToolResultObs[]>;

	/** Reads the `given` fields both adapters apply the same way. */
	protected applyGiven(given: Given): void {
		this.persisted = given.parent?.persisted ?? true;
		this.confirmAnswer = given.ui?.confirmAnswer ?? "none";
		this.availability = { ...(given.modelAvailability ?? {}) };
		this.parentTools = given.parent?.tools ?? [...DEFAULT_PARENT_TOOLS];
	}

	protected writeAgentConfig(given: Given): Promise<void> {
		return writeAgentConfig({
			dir: this.dir,
			agentDir: this.agentDir,
			cwd: this.cwd,
			sessionDir: this.sessionDir,
			fakeUrl: this.fake.url,
			given,
			availability: this.availability,
		});
	}

	/** Scripts the parent LLM to emit `calls` in one assistant turn (parallel when more than one), then reply. */
	async callTools(calls: ToolCall[]): Promise<ToolResultObs[]> {
		this.abortRequested = false;
		const only = calls.at(0);
		await this.fake.setDefault([
			calls.length === 1 && only !== undefined
				? { toolCall: { name: only.name, args: only.args ?? {} } }
				: { toolCalls: calls.map((c) => ({ name: c.name, args: c.args ?? {} })) },
			{ reply: "parent-done" },
		]);
		return this.parentTurn("go");
	}
	spawn(args: SpawnArgs): Promise<ToolResultObs[]> {
		return this.callTools([{ name: "spawn", args }]);
	}
	async prompt(text: string): Promise<void> {
		this.abortRequested = false;
		await this.parentTurn(text);
	}

	async setReadonly(on: boolean): Promise<void> {
		if (on === this.readonlyOn) {
			return;
		}
		await this.command("readonly", "");
		this.readonlyOn = on;
	}
	deleteArtifact(childId: string): Promise<void> {
		return deleteStoreArtifact(this.sessionDir, childId);
	}
	ageArtifacts(days: number): Promise<void> {
		return ageStoreArtifacts(this.sessionDir, days);
	}

	lastToolResult(): ToolResultObs | undefined {
		return this.results.at(-1);
	}
	toolResults(): ToolResultObs[] {
		return [...this.results];
	}
	notifications(): NotificationObs[] {
		return [...this.notes];
	}
	uiPrompts(): UiPromptObs[] {
		return [...this.prompts];
	}
	async effects(): Promise<string[]> {
		const raw = await readFile(join(this.dir, "effects.log"), "utf8").catch(() => "");
		return raw.split("\n").filter(Boolean);
	}
	async ledger(session?: string): Promise<LedgerObs[]> {
		const file = session ?? this.parentSessionHandle();
		return foldLedger(file !== undefined && file !== "" ? await readFile(file, "utf8").catch(() => "") : "");
	}
	store(): Promise<StoreObs[]> {
		return scanStore(join(this.sessionDir, SPAWN_STORE_DIRNAME));
	}
	async sessionList(): Promise<SessionListObs[]> {
		const listed = await SessionManager.list(this.cwd, this.sessionDir).catch((): SessionInfo[] => []);
		return listed.map((s) => ({ id: s.id }));
	}
	parentSessionDigest(): Promise<string> {
		return sha256File(this.parentSessionHandle());
	}
}

export function splitModel(ref: string): { provider: string; modelId: string } {
	const i = ref.indexOf("/");
	return { provider: ref.slice(0, i), modelId: ref.slice(i + 1) };
}

/** models.json for the fake provider; `availability` maps `fake/<id>` to false to hide a model. */
export function modelsJson(fakeUrl: string, availability: Record<string, boolean | undefined>): string {
	const models = [{ id: "fake-a" }, { id: "fake-b", reasoning: true }].filter((m) => availability[`fake/${m.id}`] !== false);
	return JSON.stringify({ providers: { fake: { baseUrl: fakeUrl.replace(/\/?$/, "") + "/v1", api: "openai-completions", apiKey: "fake-key", models } } });
}

/** Writes the agent dir (effect-probe config, models, settings, model groups) and creates cwd/sessionDir. */
async function writeAgentConfig(o: {
	dir: string;
	agentDir: string;
	cwd: string;
	sessionDir: string;
	fakeUrl: string;
	given: Given;
	availability: Record<string, boolean | undefined>;
}): Promise<void> {
	const { agentDir, given } = o;
	await mkdir(join(agentDir, "extensions"), { recursive: true });
	await mkdir(o.cwd, { recursive: true });
	await mkdir(o.sessionDir, { recursive: true });
	const effectLog = join(o.dir, "effects.log");
	await writeFile(effectLog, "");
	await writeFile(join(agentDir, "effect-config.json"), JSON.stringify({ log: effectLog, adminUrl: o.fakeUrl }));
	// Parent and child sessions discover the probe in the agent dir; the shim re-exports the real module.
	await writeFile(join(agentDir, "extensions", "effect-probe.ts"), `export { default } from ${JSON.stringify(EFFECT_PROBE)};\n`);
	await writeFile(join(agentDir, "models.json"), modelsJson(o.fakeUrl, o.availability));
	const r = given.retries;
	await writeFile(
		join(agentDir, "settings.json"),
		JSON.stringify({
			retry: { enabled: r?.enabled ?? false, maxRetries: r?.maxRetries ?? 0, provider: { maxRetries: r?.providerMaxRetries ?? 0 } },
		}),
	);
	if (given.groups !== undefined) {
		const groups: Record<string, unknown> = {};
		for (const [name, refs] of Object.entries(given.groups)) {
			groups[name] = {
				models: refs.map((ref) => {
					const [model, thinking] = ref.split(":");
					return { ...splitModel(model), ...(thinking !== "" ? { thinkingLevel: thinking } : {}) };
				}),
			};
		}
		await mkdir(join(agentDir, "pi-schematic"), { recursive: true });
		await writeFile(join(agentDir, "pi-schematic", "model-groups.json"), JSON.stringify({ version: 2, groups }));
	}
}

/** Control of a fake LLM purely over its HTTP admin API (works for an in-process or a separate-process server). */
class HttpFakeControl implements FakeLlmControl {
	private baseUrl = "";
	get url(): string {
		return this.baseUrl;
	}
	/** Points the control at a started fake server (e.g. `http://127.0.0.1:PORT`). */
	attach(url: string): void {
		this.baseUrl = url;
	}
	private async post(path: string, body: unknown): Promise<void> {
		const r = await fetch(`${this.url}/__admin/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
		if (!r.ok) {
			throw new Error(`fake-llm admin ${path} failed: ${r.status} ${await r.text()}`);
		}
	}
	private async get(path: string): Promise<unknown> {
		const r = await fetch(`${this.url}/__admin/${path}`);
		if (!r.ok) {
			throw new Error(`fake-llm admin ${path} failed: ${r.status} ${await r.text()}`);
		}
		return r.json();
	}
	arm(name: string, steps: StepInput[]) {
		return this.post("scripts", { name, steps });
	}
	setDefault(steps: StepInput[]) {
		return this.post("default", { steps });
	}
	outage(mode: OutageMode, opts: { status?: number; body?: unknown; scripts?: string[] } = {}) {
		return this.post("outage", { mode, ...opts });
	}
	release(script?: string, text?: string) {
		return this.post("release", { ...(script === undefined ? {} : { script }), ...(text === undefined ? {} : { text }) });
	}
	async requests(script?: string): Promise<RequestRecord[]> {
		// The fake server is part of this harness, so its admin responses are trusted.
		return trusted<RequestRecord[]>(await this.get(`requests${script === undefined ? "" : `?script=${encodeURIComponent(script)}`}`));
	}
	async state(): Promise<FakeLlmState> {
		return trusted<FakeLlmState>(await this.get("state"));
	}
	reset() {
		return this.post("reset", {});
	}
}

function isDisposition(value: unknown): value is Disposition {
	return value === "resumeEligible" || value === "remediationRequired" || value === "terminal";
}

/** Folds spawn-ledger custom entries of a parent session JSONL, ACTIVE branch only (root..last entry). */
export function foldLedger(raw: string): LedgerObs[] {
	const entries: Record<string, unknown>[] = raw.split("\n").flatMap((line) => {
		if (line === "") {
			return [];
		}
		try {
			const value: unknown = JSON.parse(line);
			return isRecord(value) ? [value] : [];
		} catch {
			return [];
		}
	});
	const byId = new Map(entries.flatMap((entry) => (typeof entry.id === "string" ? [[entry.id, entry] as const] : [])));
	const active = new Set<string>();
	let leaf = entries.at(-1);
	while (leaf !== undefined && typeof leaf.id === "string" && !active.has(leaf.id)) {
		active.add(leaf.id);
		leaf = typeof leaf.parentId === "string" ? byId.get(leaf.parentId) : undefined;
	}
	return entries.flatMap((entry) => {
		if (!active.has(typeof entry.id === "string" ? entry.id : "") || entry.type !== "custom" || entry.customType !== SPAWN_LEDGER_CUSTOM_TYPE) {
			return [];
		}
		const data = entry.data;
		if (!isRecord(data)) {
			return [];
		}
		const { childId, event, disposition } = data;
		return typeof childId === "string" && typeof event === "string" ? [{ childId, event, ...(isDisposition(disposition) ? { disposition } : {}) }] : [];
	});
}
/** Child artifacts: every `<ts>_<id>.jsonl` below the spawn store root (recursive). The parent file lives outside it. */
export async function scanStore(root: string): Promise<StoreObs[]> {
	const out: StoreObs[] = [];
	const walk = async (dir: string): Promise<void> => {
		for (const ent of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
			const p = join(dir, ent.name);
			if (ent.isDirectory()) {
				await walk(p);
			} else {
				const m = /_([\w.-]+)\.jsonl$/.exec(ent.name);
				const childId = m?.[1];
				if (childId !== undefined) {
					out.push({ childId, exists: true });
				}
			}
		}
	};
	await walk(root);
	return out.sort((x, y) => x.childId.localeCompare(y.childId));
}

const DAY_MS = 86_400_000;

/** Moves every store entry's mtime/atime `days` into the past. */
async function ageStoreArtifacts(sessionDir: string, days: number): Promise<void> {
	const walk = async (dir: string): Promise<void> => {
		for (const ent of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
			const f = join(dir, ent.name);
			if (ent.isDirectory()) {
				await walk(f);
			}
			const when = new Date((await stat(f)).mtimeMs - days * DAY_MS);
			await utimes(f, when, when);
		}
	};
	await walk(join(sessionDir, SPAWN_STORE_DIRNAME));
}

async function deleteStoreArtifact(sessionDir: string, childId: string): Promise<void> {
	const walk = async (dir: string): Promise<void> => {
		if (!existsSync(dir)) {
			return;
		}
		for (const ent of await readdir(dir, { withFileTypes: true })) {
			const f = join(dir, ent.name);
			if (ent.isDirectory()) {
				await walk(f);
			} else if (ent.name.endsWith(`_${childId}.jsonl`) || ent.name === `${childId}.jsonl`) {
				await rm(f, { force: true });
			}
		}
	};
	await walk(join(sessionDir, SPAWN_STORE_DIRNAME));
}

async function sha256File(file: string | undefined): Promise<string> {
	return createHash("sha256")
		.update(file !== undefined ? await readFile(file).catch(() => Buffer.alloc(0)) : Buffer.alloc(0))
		.digest("hex");
}
