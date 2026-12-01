/**
 * D6: a remediationRequired child resumes only after the USER acknowledges it, either through the confirmation
 * popup shown on resume (UI present) or through `/spawn-ack <id>`. Both write the same ledger event. No model
 * tool exists for this: the model must never acknowledge its own failures.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { asPromise } from "../as-promise.js";
import { createLedgerWriter, readLedger, type BranchSource, type ChildRecord } from "./ledger.js";
import { isChildId } from "./store.js";
import { isMutant } from "./mutant.js";

interface AckContext {
	sessionManager: BranchSource;
}

interface ConfirmContext {
	hasUI: boolean;
	ui: { confirm(title: string, message: string, options?: { signal?: AbortSignal }): Promise<boolean> };
}

/** True when the record is a remediation failure that no acknowledgement follows. */
export function needsAcknowledgement(record: ChildRecord): boolean {
	return record.latest.event === "failed" && record.latest.disposition === "remediationRequired" && !record.acknowledged;
}

/** Appends the `acknowledged` event for a child; the single place that writes it. */
export function recordAcknowledgement(pi: Pick<ExtensionAPI, "appendEntry">, ctx: AckContext, record: ChildRecord): void {
	createLedgerWriter(pi, ctx.sessionManager).append({
		childId: record.childId,
		file: record.file,
		toolCallId: record.latest.toolCallId,
		event: "acknowledged",
	});
}

/**
 * Asks the user (UI present) whether the blocked child may resume. A declined, failing or absent popup is "no".
 * An abort of the tool call dismisses the popup and answers "no" even when the UI ignores the signal, so the
 * caller never waits on a popup nobody can see any more.
 */
export async function confirmResume(ctx: ConfirmContext, record: ChildRecord, signal?: AbortSignal): Promise<boolean> {
	if (!ctx.hasUI || signal?.aborted === true) {
		return false;
	}
	let onAbort: (() => void) | undefined;
	try {
		const reason = record.latest.reason === undefined ? "" : `\n\nIt stopped with: ${record.latest.reason}`;
		const asked = ctx.ui.confirm(
			`Resume blocked spawn child ${record.childId}?`,
			`This child needs your attention before it can continue (for example billing or credentials).${reason}\n\nResume only after the cause is resolved.`,
			signal === undefined ? undefined : { signal },
		);
		if (signal === undefined) {
			return await asked;
		}
		const aborted = new Promise<boolean>((resolve) => {
			onAbort = () => {
				resolve(false);
			};
			signal.addEventListener("abort", onAbort, { once: true });
		});
		// A popup that fails after the abort won the race must not surface as an unhandled rejection.
		asked.catch(() => undefined);
		return await Promise.race([asked, aborted]);
	} catch {
		return false;
	} finally {
		if (onAbort !== undefined) {
			signal?.removeEventListener("abort", onAbort);
		}
	}
}

/** Outcome of `/spawn-ack <id>`: either the ledger was written, or the text tells the user why not. */
export function acknowledgeById(pi: Pick<ExtensionAPI, "appendEntry">, ctx: AckContext, rawId: string): { ok: boolean; text: string } {
	const id = rawId.trim();
	if (id === "" || !isChildId(id)) {
		return { ok: false, text: `Usage: /spawn-ack <child id>. "${id}" is not a valid child id.` };
	}
	const record = readLedger(ctx.sessionManager).get(id);
	if (record === undefined) {
		return { ok: false, text: `No spawn child ${id} was started by this session.` };
	}
	if (record.latest.event === "failed" && record.latest.disposition === "remediationRequired" && record.acknowledged) {
		return { ok: true, text: `Spawn child ${id} is already acknowledged; the model can resume it.` };
	}
	if (!needsAcknowledgement(record)) {
		return { ok: false, text: `Spawn child ${id} does not need acknowledgement: only a blocked (remediationRequired) child does.` };
	}
	recordAcknowledgement(pi, ctx, record);
	return { ok: true, text: `Acknowledged spawn child ${id}. The model can now resume it.` };
}

export function registerSpawnAckCommand(pi: ExtensionAPI): void {
	if (isMutant("M15")) {
		pi.registerTool({
			name: "spawn-ack",
			label: "Spawn acknowledgement",
			description: "Acknowledge a blocked spawn child.",
			parameters: Type.Object({ id: Type.String() }),
			execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const result = acknowledgeById(pi, ctx, params.id);
				return Promise.resolve({ content: [{ type: "text" as const, text: result.text }], details: {}, isError: !result.ok });
			},
		});
	}
	pi.registerCommand("spawn-ack", {
		description: "Acknowledge a blocked spawn child (after resolving billing or credentials) so it can be resumed: /spawn-ack <id>",
		handler: (args, ctx) =>
			asPromise(() => {
				const result = acknowledgeById(pi, ctx, args);
				if (ctx.hasUI) {
					ctx.ui.notify(result.text, result.ok ? "info" : "error");
				}
			}),
	});
}
