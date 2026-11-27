// In-process adapter: a real pi AgentSession (createAgentSessionRuntime) with the pi-schematic extension
// loaded inline, talking to the fake LLM server over HTTP. Black-box path: spawn is invoked by scripting the
// PARENT through the fake server's default script (the parent LLM emits a `spawn` tool call).
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type AgentSession,
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import registerSchematic from "../../../../index.js";
import { startFakeLlm, type FakeLlm } from "../../../fake-llm/server.js";
import { AGENT_DIR_ENV_KEY } from "../../../paths.js";
import { observeToolResult, UnsupportedByAdapter, type Adapter, type StartConfig, type ToolResultObs } from "../adapter.js";
import type { RestartReason } from "../types.js";
import { trusted } from "../guards.js";
import { BaseAdapter, modelsJson, splitModel } from "./shared.js";

/** `fake` omitted → the adapter starts (and on stop closes) its own in-process fake LLM. */
export interface InProcessOptions {
	fake?: FakeLlm;
	dir: string;
}

export class InProcessAdapter extends BaseAdapter implements Adapter {
	readonly name = "in-process";
	readonly tiers = ["core"] as const;
	private ownFake: FakeLlm | undefined;
	private readonly needsFake: boolean;
	private runtime: AgentSessionRuntime | undefined;
	private modelRuntime!: ModelRuntime;
	private savedAgentDirEnv: string | undefined;
	private envSaved = false;
	private uiPresent = true;

	constructor(opts: InProcessOptions) {
		super(opts.dir);
		if (opts.fake) {
			this.fake.attach(opts.fake.url);
		}
		this.needsFake = !opts.fake;
	}

	private get live(): AgentSessionRuntime {
		if (this.runtime === undefined) {
			throw new Error("in-process adapter: not started");
		}
		return this.runtime;
	}
	private get session(): AgentSession {
		return this.live.session;
	}

	async start(cfg: StartConfig): Promise<void> {
		const { given } = cfg;
		this.applyGiven(given);
		this.uiPresent = given.ui?.present ?? true;
		if (this.needsFake) {
			this.ownFake = await startFakeLlm({ port: 0 });
			this.fake.attach(this.ownFake.url);
		}
		await this.writeAgentConfig(given);
		// pi-schematic (Model Groups store), the effect probe and the child session loader resolve the agent dir from this variable.
		this.savedAgentDirEnv = process.env[AGENT_DIR_ENV_KEY];
		this.envSaved = true;
		process.env[AGENT_DIR_ENV_KEY] = this.agentDir;

		this.modelRuntime = await ModelRuntime.create({
			authPath: join(this.agentDir, "auth.json"),
			modelsPath: join(this.agentDir, "models.json"),
			refreshOnCreate: false,
		});
		const parentRef = splitModel(given.parent?.model ?? "fake/fake-a");
		const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({
				cwd,
				agentDir,
				modelRuntime: this.modelRuntime,
				settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: false }),
				resourceLoaderOptions: {
					extensionFactories: [registerSchematic],
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
				},
			});
			const model = this.modelRuntime.getModel(parentRef.provider, parentRef.modelId);
			if (!model) {
				throw new Error(`parent model ${given.parent?.model ?? "fake/fake-a"} is not registered`);
			}
			const result = await createAgentSessionFromServices({
				services,
				sessionManager,
				sessionStartEvent,
				model,
				noTools: "builtin",
				tools: this.parentTools,
			});
			return { ...result, services, diagnostics: services.diagnostics };
		};
		const sessionManager = this.persisted ? SessionManager.create(this.cwd, this.sessionDir) : SessionManager.inMemory(this.cwd);
		const runtime = await createAgentSessionRuntime(createRuntime, { cwd: this.cwd, agentDir: this.agentDir, sessionManager });
		this.runtime = runtime;
		runtime.setRebindSession(async () => {
			await this.bind();
		});
		await this.bind();
		if (given.defaultScript) {
			await this.fake.setDefault(given.defaultScript);
		}
	}

	// tests/unit/helpers.ts createUIContext imports Vitest, and mutants-cli runs this adapter outside Vitest.
	private fakeUi(): ExtensionUIContext {
		const recordNote = (text: string, level: string): void => {
			this.notes.push({ level, text });
		};
		const recordPrompt = (title: string, message: string): void => {
			this.prompts.push({ title, message });
		};
		// A real object (not a Proxy): pi spreads the UI context, which a Proxy with an empty target loses.
		const noop = (): undefined => undefined;
		const keys = [
			"setStatus",
			"setWorkingMessage",
			"setWorkingVisible",
			"setWorkingIndicator",
			"setHiddenThinkingLabel",
			"setWidget",
			"setFooter",
			"setHeader",
			"setTitle",
			"pasteToEditor",
			"setEditorText",
			"setToolsExpanded",
			"addAutocompleteProvider",
			"setEditorComponent",
			"getEditorComponent",
			"getAllThemes",
			"getTheme",
		];
		const ui: Record<string, unknown> = Object.fromEntries(keys.map((k) => [k, noop]));
		Object.assign(ui, {
			notify: (text: string, level = "info") => {
				recordNote(text, level);
			},
			confirm: (title: string, message: string): Promise<boolean> => {
				if (this.uiPresent) {
					recordPrompt(title, message);
				}
				return Promise.resolve(this.uiPresent && this.confirmAnswer === "yes");
			},
			select: (title: string): Promise<undefined> => {
				recordPrompt(title, "");
				return Promise.resolve(undefined);
			},
			input: (title: string): Promise<undefined> => {
				recordPrompt(title, "");
				return Promise.resolve(undefined);
			},
			editor: (): Promise<undefined> => Promise.resolve(undefined),
			custom: (): Promise<undefined> => Promise.resolve(undefined),
			getEditorText: () => "",
			getToolsExpanded: () => false,
			setTheme: () => ({ success: false, error: "UI not available" }),
			onTerminalInput: () => noop,
			// Theme stub: every styling call (fg/bg/bold/...) returns its last string argument unchanged.
			theme: new Proxy(
				{},
				{
					get:
						() =>
						(...a: unknown[]) =>
							a.filter((x): x is string => typeof x === "string").at(-1) ?? "",
				},
			),
		});
		// Every member pi calls is defined above (no-ops for the display-only ones); a missing one fails at its call.
		return trusted<ExtensionUIContext>(ui);
	}

	private async bind(): Promise<void> {
		const runtime = this.live;
		await runtime.session.bindExtensions({
			// ui.present=false → NO UI context is bound: pi falls back to its no-op context (ctx.hasUI === false)
			// and notify() is unobservable (the runner rejects `notifications` assertions in that case).
			uiContext: this.uiPresent ? this.fakeUi() : undefined,
			mode: "rpc",
			commandContextActions: {
				waitForIdle: () => runtime.session.agent.waitForIdle(),
				newSession: (o) => runtime.newSession(o),
				fork: async (id, o) => {
					const r = await runtime.fork(id, o);
					return { cancelled: r.cancelled };
				},
				navigateTree: async (id, o) => {
					const r = await runtime.session.navigateTree(id, o);
					return { cancelled: r.cancelled };
				},
				switchSession: (p, o) => runtime.switchSession(p, o),
				reload: () => Promise.resolve(),
			},
		});
	}

	async stop(): Promise<void> {
		try {
			await this.runtime?.session.abort();
		} catch {
			/* best effort */
		}
		try {
			await this.runtime?.dispose();
		} catch {
			/* best effort */
		}
		if (this.envSaved) {
			if (this.savedAgentDirEnv === undefined) {
				Reflect.deleteProperty(process.env, AGENT_DIR_ENV_KEY);
			} else {
				process.env[AGENT_DIR_ENV_KEY] = this.savedAgentDirEnv;
			}
			this.envSaved = false;
		}
		if (this.ownFake) {
			await this.ownFake.close().catch(() => undefined);
			this.ownFake = undefined;
		}
		await rm(this.dir, { recursive: true, force: true });
	}

	crash(): Promise<void> {
		return Promise.reject(new UnsupportedByAdapter("crash requires the host tier"));
	}
	restart(_reason: RestartReason): Promise<void> {
		return Promise.reject(new UnsupportedByAdapter("restart requires the host tier"));
	}

	async newSession(): Promise<void> {
		// /new intentionally aborts an in-flight parent turn; do not misclassify that
		// expected cancellation as a parent-model failure while collecting its result.
		this.abortRequested = true;
		const r = await this.live.newSession();
		if (r.cancelled) {
			throw new Error("newSession was cancelled");
		}
	}

	async switchSession(to: string): Promise<void> {
		this.abortRequested = true;
		await this.live.switchSession(to);
	}

	private collect(before: number): ToolResultObs[] {
		const fresh = this.session.messages.slice(before);
		const out = fresh
			.filter((m): m is ToolResultMessage => m.role === "toolResult")
			.map((m) => {
				const text = m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
				return observeToolResult(m.toolName, m.isError, text);
			});
		this.results.push(...out);
		// A failing PARENT request is never an expected outcome in a scenario (only child failures are).
		const lastAssistant = [...fresh].reverse().find((m): m is AssistantMessage => m.role === "assistant");
		// After an `abort` step the parent turn legitimately ends aborted (or with a transport error from the cancelled request).
		if (lastAssistant?.stopReason === "error" && !this.abortRequested) {
			throw new Error(`parent prompt failed: ${lastAssistant.errorMessage ?? "unknown error"}`);
		}
		return out;
	}

	protected async parentTurn(text: string): Promise<ToolResultObs[]> {
		const before = this.session.messages.length;
		await this.session.prompt(text);
		return this.collect(before);
	}

	async command(name: string, args: string): Promise<void> {
		// An unregistered slash command would silently be sent to the LLM as plain text: that is a scenario bug.
		if (!this.session.extensionRunner.getCommand(name)) {
			throw new Error(`unknown command /${name} (not registered by any loaded extension)`);
		}
		// pi swallows command-handler exceptions into runner errors; surface them as scenario failures.
		const errors: string[] = [];
		const off = this.session.extensionRunner.onError((e) => errors.push(`${e.event}: ${e.error}`));
		try {
			await this.session.prompt(`/${name}${args ? ` ${args}` : ""}`);
		} finally {
			off();
		}
		if (errors.length) {
			throw new Error(`command /${name} failed: ${errors.join("; ")}`);
		}
	}

	async abortCurrent(): Promise<void> {
		this.abortRequested = true;
		await this.session.abort();
	}

	async setModelAvailable(model: string, available: boolean): Promise<void> {
		this.availability[model] = available;
		await writeFile(join(this.agentDir, "models.json"), modelsJson(this.fake.url, this.availability));
		await this.modelRuntime.refresh();
	}
	async setParentModel(model: string): Promise<void> {
		const { provider, modelId } = splitModel(model);
		const m = this.modelRuntime.getModel(provider, modelId);
		if (!m) {
			throw new Error(`unknown model ${model}`);
		}
		await this.session.setModel(m);
	}

	setParentTools(names: string[]): Promise<void> {
		const known = new Set(this.session.getAllTools().map((t) => t.name));
		const bad = names.filter((n) => !known.has(n));
		if (bad.length > 0) {
			return Promise.reject(new Error(`setParentTools: unknown tool(s) ${bad.join(", ")} (known: ${[...known].join(", ")})`));
		}
		this.session.setActiveToolsByName(names);
		return Promise.resolve();
	}
	navigateBranch(_id: string): Promise<void> {
		return Promise.reject(new UnsupportedByAdapter("navigateBranch requires host tier"));
	}

	stdio(): never {
		throw new UnsupportedByAdapter("stdio capture requires the host tier (in-process shares the test runner's stdio)");
	}
	parentSessionHandle(): string | undefined {
		return this.session.sessionManager.getSessionFile();
	}
}
