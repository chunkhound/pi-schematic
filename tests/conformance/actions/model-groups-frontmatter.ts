// Model Groups and frontmatter adapter actions: prompt/skill frontmatter files, interactive input,
// before_agent_start, a Model Groups host with project scope, its /model-groups UI driven by key
// presses, Model Groups persistence faults and whether the host has a UI. See
// contracts/pi-events/v1/adapter-protocol.md "Notebook, readonly, Model Groups and frontmatter actions".
//
// Every action drives the real extension; the adapter decides nothing about events.

import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Component } from "@earendil-works/pi-tui";
import { CONFIG_DIR_NAME, type SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import { __setModelGroupsFsForTests } from "../../../model-groups/store.js";
import { createCustomUI, createModelRegistry, testModel, theme } from "../../unit/helpers.js";
import { createBeforeAgentStartEvent, getHandlers, type HostEvent } from "../../unit/test-host.js";
import type { Json, JsonObject, Step } from "../protocol.js";
import { numberArg, objectArg, optionalStringArg, recordOutcome, stringArg, type ActionHandler, type PiWorld } from "../world.js";

/** One frontmatter file: `kind` skill or prompt, its `name`, and its raw frontmatter `lines`. */
interface FrontmatterFile {
	kind: "skill" | "prompt";
	name: string;
	frontmatter: string;
}

function filesArg(step: Step): FrontmatterFile[] {
	const value = step.files ?? [];
	if (!Array.isArray(value)) {
		throw new Error(`${step.act}: files must be an array`);
	}
	return value.map((item) => {
		if (item === null || typeof item !== "object" || Array.isArray(item) || typeof item.name !== "string" || typeof item.frontmatter !== "string") {
			throw new Error(`${step.act}: each file needs a name and frontmatter`);
		}
		return { kind: item.kind === "skill" ? "skill" : "prompt", name: item.name, frontmatter: item.frontmatter };
	});
}

/** An isolated temp directory removed at close. */
function tempDir(world: PiWorld, label: string): string {
	const dir = mkdtempSync(join(tmpdir(), `pi-schematic-conformance-${label}-`));
	world.onClose(() => {
		rmSync(dir, { recursive: true, force: true });
	});
	return dir;
}

/**
 * Skill and prompt files with the given frontmatter, registered as pi's commands (`/skill:<name>`
 * and `/<name>`; `extraCommands` adds non-prompt commands by name), plus the parent model
 * (`parentModel`) and the models the registry knows (`models`, `auth: false` for no configured
 * auth; `setModel: false` makes `pi.setModel` refuse).
 */
const frontmatterHost: ActionHandler = (world, step) => {
	const dir = tempDir(world, "frontmatter");
	// Global prompts resolve from the agent directory: an empty one, never the user's.
	if (step.keepAgentDir !== true) {
		useAgentDir(world, tempDir(world, "frontmatter-agent"));
	}
	const commands: SlashCommandInfo[] = filesArg(step).map((file) => {
		const path = join(dir, `${file.kind}-${file.name}.md`);
		writeFileSync(path, `---\n${file.frontmatter}\n---\nbody\n`);
		const sourceInfo = { path, source: "local", scope: "project" as const, origin: "top-level" as const };
		return file.kind === "skill" ? { name: `skill:${file.name}`, source: "skill", sourceInfo } : { name: file.name, source: "prompt", sourceInfo };
	});
	const extra = Array.isArray(step.extraCommands) ? step.extraCommands.filter((name): name is string => typeof name === "string") : [];
	for (const name of extra) {
		commands.push({ name, source: "extension", sourceInfo: { path: `<extension:${name}>`, source: "extension", scope: "temporary", origin: "top-level" } });
	}
	world.pi.setCommands(commands);
	skillsOf.set(
		world,
		filesArg(step).flatMap((file) => (file.kind === "skill" ? [{ name: file.name, filePath: join(dir, `skill-${file.name}.md`), baseDir: dir }] : [])),
	);
	configureModels(world, step);
	if (step.setModel === false) {
		Object.defineProperty(world.pi, "setModel", { configurable: true, writable: true, value: () => Promise.resolve(false) });
	}
	return Promise.resolve();
};

function configureModels(world: PiWorld, step: Step): void {
	const model = (value: JsonObject) => {
		if (typeof value.provider !== "string" || typeof value.id !== "string") {
			throw new Error(`${step.act}: a model needs string provider and id`);
		}
		return testModel({
			provider: value.provider,
			id: value.id,
			input: ["text"],
			reasoning: value.reasoning === true,
		});
	};
	if (step.parentModel !== undefined) {
		world.hostModel = model(objectArg(step, "parentModel"));
	}
	if (step.models !== undefined) {
		const list = Array.isArray(step.models) ? step.models : [];
		const catalog = list.flatMap((item) =>
			item !== null && typeof item === "object" && !Array.isArray(item) ? [{ model: model(item), auth: item.auth !== false }] : [],
		);
		const models = catalog.map((entry) => entry.model);
		world.hostModelRegistry = createModelRegistry({
			getAll: () => models,
			getAvailable: () => catalog.filter((entry) => entry.auth).map((entry) => entry.model),
			find: (provider, id) => catalog.find((entry) => entry.model.provider === provider && entry.model.id === id)?.model,
			hasConfiguredAuth: (m) => catalog.some((entry) => entry.auth && entry.model.provider === m.provider && entry.model.id === m.id),
		});
	}
}

/** Interactive input as pi delivers it to `input` handlers (`source` interactive, optional `streaming`). */
const input: ActionHandler = async (world, step) => {
	const text = stringArg(step, "text");
	const source = optionalStringArg(step, "source") ?? "interactive";
	const streaming = optionalStringArg(step, "streaming");
	const results: unknown[] = [];
	await recordOutcome(world, optionalStringArg(step, "as") ?? "event.input", async () => {
		for (const handler of getHandlers(world.pi, "input")) {
			const event: HostEvent<"input"> = {
				type: "input",
				text,
				source: source === "extension" ? "extension" : "interactive",
				...(streaming === "steer" || streaming === "followUp" ? { streamingBehavior: streaming } : {}),
			};
			const result: unknown = await handler(event, world.ctx());
			results.push(result ?? null);
			if (result !== null && typeof result === "object" && "action" in result && result.action === "handled") {
				break;
			}
		}
		return results;
	});
};

// The skills pi's final metadata lists at before_agent_start: the frontmatterHost skill files.
const skillsOf = new WeakMap<PiWorld, { name: string; filePath: string; baseDir: string }[]>();

/** A user-prompt `before_agent_start` whose final metadata lists the frontmatterHost skills. */
const beforeAgentStart: ActionHandler = async (world, step) => {
	const skills = (skillsOf.get(world) ?? []).map((skill) => ({
		...skill,
		description: "",
		disableModelInvocation: false,
		sourceInfo: { path: skill.filePath, source: "local", scope: "project" as const, origin: "top-level" as const },
	}));
	await recordOutcome(world, optionalStringArg(step, "as") ?? "event.before_agent_start", async () => {
		for (const handler of getHandlers(world.pi, "before_agent_start")) {
			await handler(createBeforeAgentStartEvent({ skills }), world.ctx());
		}
		return null;
	});
};

/** Point pi's agent directory at `dir` until close. */
function useAgentDir(world: PiWorld, dir: string): void {
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	world.onClose(() => {
		if (previous === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previous;
		}
	});
}

const mgDirs = new WeakMap<PiWorld, { agentDir: string; projectDir: string }>();

/** Record the group names each Model Groups config file holds now (`null`: no readable file) under `as` (default `modelGroups.files`). */
const recordModelGroupsFiles: ActionHandler = (world, step) => {
	const dirs = mgDirs.get(world);
	if (dirs === undefined) {
		throw new Error(`${step.act}: no modelGroupsHost`);
	}
	const names = (file: string): Json => {
		try {
			const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
			const groups = parsed !== null && typeof parsed === "object" && "groups" in parsed ? parsed.groups : undefined;
			return groups !== null && typeof groups === "object" ? Object.keys(groups).sort() : null;
		} catch {
			return null;
		}
	};
	world.record(optionalStringArg(step, "as") ?? "modelGroups.files", {
		global: names(join(dirs.agentDir, "pi-schematic", "model-groups.json")),
		project: names(join(dirs.projectDir, CONFIG_DIR_NAME, "pi-schematic", "model-groups.json")),
	});
	return Promise.resolve();
};

/**
 * A Model Groups host: an isolated agent directory (global scope) and project directory, each with
 * an optional config (`global`, `project`: `groups` objects; a string writes that raw text),
 * `projectTrusted`, and the models the registry knows (`models`, as `frontmatterHost`).
 */
const modelGroupsHost: ActionHandler = (world, step) => {
	const agentDir = tempDir(world, "mg-agent");
	const projectDir = tempDir(world, "mg-project");
	const write = (dir: string, value: Json | undefined) => {
		if (value === undefined) {
			return;
		}
		mkdirSync(join(dir, "pi-schematic"), { recursive: true });
		writeFileSync(join(dir, "pi-schematic", "model-groups.json"), typeof value === "string" ? value : JSON.stringify({ version: 2, groups: value }));
	};
	write(agentDir, step.global);
	write(join(projectDir, CONFIG_DIR_NAME), step.project);
	useAgentDir(world, agentDir);
	mgDirs.set(world, { agentDir, projectDir });
	world.cwd = projectDir;
	world.projectTrusted = step.projectTrusted === true;
	configureModels(world, step);
	return Promise.resolve();
};

const KEYS: Record<string, string> = {
	enter: "\r",
	esc: "\u001b",
	down: "\u001b[B",
	up: "\u001b[A",
	delete: "D",
	backspace: "\u007f",
};

/**
 * Run `/model-groups` and press `keys` (`enter`, `esc`, `down`, `up`, `delete`, `backspace`, or
 * literal text) in its UI, then close it with `esc` presses. Rendering happens between presses.
 */
const modelGroupsUi: ActionHandler = async (world, step) => {
	const keys = Array.isArray(step.keys) ? step.keys.filter((key): key is string => typeof key === "string") : [];
	world.customUi = createCustomUI(theme, (component: Component) => {
		const press = (data: string) => {
			component.render(100);
			component.handleInput?.(data);
		};
		for (const key of keys) {
			press(KEYS[key] ?? key);
		}
		for (let i = 0; i < 8; i++) {
			press(KEYS.esc);
		}
	});
	await recordOutcome(world, optionalStringArg(step, "as") ?? "command.model-groups", async () => {
		const command = world.pi.commands.get("model-groups");
		if (command === undefined) {
			throw new Error("model-groups is not registered");
		}
		await command.handler("", world.ctx());
		return null;
	});
	world.customUi = undefined;
};

/**
 * Model Groups file-system fault, from now: `fault: "rename"` makes the `nth` (1-based) config
 * commit (`renameSync`) throw; `fault: "readAfterCommit"` lets commits succeed, then makes every
 * later config read fail (a save whose normal refresh fails).
 */
const modelGroupsFsFault: ActionHandler = (world, step) => {
	let calls = 0;
	const nth = typeof step.nth === "number" ? numberArg(step, "nth") : 1;
	const tick = (what: string) => {
		calls += 1;
		if (calls === nth) {
			throw new Error(`conformance fault: model groups ${what} failed`);
		}
	};
	let committed = false;
	const fault = optionalStringArg(step, "fault") ?? "rename";
	__setModelGroupsFsForTests(
		fault === "readAfterCommit"
			? {
					renameSync: (from, to) => {
						fs.renameSync(from, to);
						committed = true;
					},
					existsSync: (target) => {
						if (committed) {
							throw new Error("conformance fault: model groups read failed");
						}
						return fs.existsSync(target);
					},
				}
			: {
					renameSync: (from, to) => {
						tick("commit");
						fs.renameSync(from, to);
					},
				},
	);
	world.onClose(() => {
		__setModelGroupsFsForTests(null);
	});
	return Promise.resolve();
};

/** Switch whether the host has a UI (`hasUI`) from now on. */
const setUI: ActionHandler = (world, step) => {
	world.hasUI = step.hasUI === true;
	return Promise.resolve();
};

export const MODEL_GROUPS_FRONTMATTER_ACTIONS: Record<string, ActionHandler> = {
	setUI,
	frontmatterHost,
	input,
	beforeAgentStart,
	modelGroupsHost,
	modelGroupsUi,
	modelGroupsFsFault,
	recordModelGroupsFiles,
};
