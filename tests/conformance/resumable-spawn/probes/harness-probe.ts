// Harness extension for the host conformance adapter. It records session starts and exposes
// operations that RpcClient cannot directly express. It writes to stdout only for the `stray` positive control.
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SPAWN_LEDGER_CUSTOM_TYPE } from "../adapter.js";
import { isRecord } from "../guards.js";

interface ProbeOptions {
	notifyOnStart?: boolean;
	stray?: boolean;
}

function probeOptions(): ProbeOptions {
	const raw = process.env.CONFORMANCE_HARNESS_PROBE ?? "{}";
	const value: unknown = JSON.parse(raw);
	if (!isRecord(value)) {
		throw new Error("CONFORMANCE_HARNESS_PROBE must contain a JSON object");
	}
	return { notifyOnStart: value.notifyOnStart === true, stray: value.stray === true };
}

export default function harnessProbe(pi: ExtensionAPI): void {
	const logPath = process.env.CONFORMANCE_HARNESS_LOG;
	if (logPath === undefined || logPath === "") {
		throw new Error("CONFORMANCE_HARNESS_LOG is not set");
	}
	const probe = probeOptions();
	if (probe.stray === true) {
		process.stdout.write("harness-stray-load\n");
	}
	pi.on("session_start", (event, ctx) => {
		appendFileSync(
			logPath,
			JSON.stringify({
				reason: event.reason,
				previousSessionFile: event.previousSessionFile ?? null,
				sessionFile: ctx.sessionManager.getSessionFile() ?? null,
			}) + "\n",
		);
		if (probe.notifyOnStart === true) {
			queueMicrotask(() => {
				ctx.ui.notify(`harness-start:${event.reason}`, "info");
			});
		}
	});
	pi.registerCommand("h-ledger", {
		description: "harness: append a spawn-ledger entry (args: <childId> <event>)",
		handler: (args) => {
			const [childId, event] = args.trim().split(/\s+/);
			// eslint-disable-next-line ban/wall-clock -- The ledger payload intentionally records its append time.
			pi.appendEntry(SPAWN_LEDGER_CUSTOM_TYPE, { childId, event, ts: Date.now() });
			return Promise.resolve();
		},
	});
	pi.registerCommand("h-reload", {
		description: "harness: ctx.reload()",
		handler: async (_args, ctx) => {
			await ctx.reload();
		},
	});
	pi.registerCommand("h-refresh-models", {
		description: "harness: refresh model registry from models.json",
		handler: async (_args, ctx) => {
			await ctx.modelRegistry.refresh();
		},
	});
	pi.registerCommand("h-tools", {
		description: "harness: set active tools (comma list)",
		handler: (args) => {
			const names = args
				.split(",")
				.map((name) => name.trim())
				.filter(Boolean);
			const known = new Set(pi.getAllTools().map((tool) => tool.name));
			const bad = names.filter((name) => !known.has(name));
			if (bad.length > 0) {
				throw new Error(`setParentTools: unknown tool(s) ${bad.join(", ")} (known: ${[...known].join(", ")})`);
			}
			pi.setActiveTools(names);
			return Promise.resolve();
		},
	});
	pi.registerCommand("h-rewind", {
		description: "harness: navigate the session tree to the first entry (sibling branch for later appends)",
		handler: async (_args, ctx) => {
			const first = ctx.sessionManager.getEntries()[0];
			const result = await ctx.navigateTree(first.id);
			if (result.cancelled) {
				throw new Error("h-rewind: navigateTree was cancelled");
			}
			// pi keeps the moved leaf in memory only; a marker entry makes the sibling branch the leaf on disk.
			pi.appendEntry("conformance-branch", { label: "h-rewind" });
		},
	});
}
