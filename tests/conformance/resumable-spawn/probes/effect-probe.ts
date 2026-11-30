// Conformance probe extension. Parent and child sessions discover it through the re-export shim the adapters write
// to `<agentDir>/extensions/effect-probe.ts`; the host parent, which runs with --no-extensions, loads it with `-e`.
// Its tools record side effects in the effect log and answer UI probes. It reads its config from
// `effect-config.json` in the agent dir, which the adapters write before the session starts.
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { AGENT_DIR_ENV_KEY } from "../../../paths.js";
import { isRecord } from "../guards.js";

interface EffectConfig {
	log: string;
	adminUrl: string;
}

function readConfig(): EffectConfig {
	const agentDir = process.env[AGENT_DIR_ENV_KEY];
	if (agentDir === undefined) {
		throw new Error(`effect probe: ${AGENT_DIR_ENV_KEY} is not set`);
	}
	const parsed: unknown = JSON.parse(readFileSync(join(agentDir, "effect-config.json"), "utf8"));
	if (typeof parsed !== "object" || parsed === null || !("log" in parsed) || !("adminUrl" in parsed)) {
		throw new Error("effect probe: effect-config.json is invalid");
	}
	const { log, adminUrl } = parsed;
	if (typeof log !== "string" || typeof adminUrl !== "string") {
		throw new Error("effect probe: effect-config.json is invalid");
	}
	return { log, adminUrl };
}

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} });

/** Host adapter only: a reply containing this text makes the session that received it stop right after it is saved. */
const HOLD_AFTER_REPLY_ENV = "CONFORMANCE_HOLD_AFTER_REPLY";
/** Written to the effect log once a session holds, so a scenario can crash the parent at exactly that boundary. */
export const HELD_EFFECT = "held-after-reply";

function textOf(content: unknown): string {
	if (!Array.isArray(content)) {
		return "";
	}
	const blocks: unknown[] = content;
	return blocks.map((block) => (isRecord(block) && typeof block.text === "string" ? block.text : "")).join("");
}

function lastAssistantText(messages: readonly unknown[]): string {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (isRecord(message) && message.role === "assistant") {
			return textOf(message.content);
		}
	}
	return "";
}

export default function effectProbe(pi: ExtensionAPI): void {
	const cfg = readConfig();
	const holdMarker = process.env[HOLD_AFTER_REPLY_ENV];
	if (holdMarker !== undefined && holdMarker !== "") {
		// agent_end fires after the final reply was saved to the session file and before prompt() returns to the
		// caller: the spawn tool has not yet recorded the child's success. The hold never returns; the scenario kills pi.
		pi.on("agent_end", async (event) => {
			if (lastAssistantText(event.messages).includes(holdMarker)) {
				appendFileSync(cfg.log, `${HELD_EFFECT}\n`);
				await new Promise<never>(() => undefined);
			}
		});
	}
	pi.registerTool({
		name: "ask",
		label: "Ask",
		description: "Conformance UI probe: asks the user a confirm question.",
		parameters: Type.Object({ title: Type.String(), message: Type.Optional(Type.String()) }),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const ok = await ctx.ui.confirm(params.title, params.message ?? "");
			return text(`answer:${ok ? "yes" : "no"}`);
		},
	});
	pi.registerTool({
		name: "hasui",
		label: "HasUI",
		description: "Conformance probe: reports ctx.hasUI.",
		parameters: Type.Object({}),
		execute(_id, _params, _signal, _onUpdate, ctx) {
			return Promise.resolve(text(`hasUI:${String(ctx.hasUI)}`));
		},
	});
	pi.registerTool({
		name: "write",
		label: "Write",
		description: "Conformance write-like probe (disabled by readonly).",
		parameters: Type.Object({ path: Type.String(), content: Type.String() }),
		execute(_id, params) {
			appendFileSync(cfg.log, `write:${params.path}\n`);
			return Promise.resolve(text(`wrote:${params.path}`));
		},
	});
	pi.registerTool({
		name: "effect",
		label: "Effect",
		description: "Conformance effect probe: records a side effect key.",
		parameters: Type.Object({ key: Type.String(), sideEffect: Type.Optional(Type.String()) }),
		async execute(_id, params) {
			appendFileSync(cfg.log, `${params.key}\n`);
			const m = /^outage:(\w+)(?:@([\w.,-]+))?$/.exec(params.sideEffect ?? "");
			if (m) {
				const mode = m[1];
				const scripts = m.at(2);
				await fetch(`${cfg.adminUrl}/__admin/outage`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ mode, ...(scripts !== undefined ? { scripts: scripts.split(",") } : {}) }),
				});
			}
			return text(`ok:${params.key}`);
		},
	});
}
