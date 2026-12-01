/**
 * Restart report: after a session (re)starts, tell the user which spawn children of the active branch are
 * unfinished. Local, synchronous and read-only (I3: the parent session is unchanged by a restart): the crash
 * is recorded in the ledger only when the child is resumed. It never contacts a model and never resumes anything.
 */

import { existsSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { needsAcknowledgement } from "./ack.js";
import { readLedger, type BranchSource } from "./ledger.js";
import { isChildLocked } from "./lock.js";
import { readChildSettled } from "./store.js";

/** Builds the report text. Undefined when nothing is unfinished. */
export function reportUnfinishedChildren(ctx: { sessionManager: BranchSource }): string | undefined {
	const lines: string[] = [];
	for (const record of readLedger(ctx.sessionManager).values()) {
		const { latest } = record;
		// A child whose session file is gone, or settled there (a fork can hide that from this branch's ledger), can never
		// resume (resume refuses it): advertising it would be a lie.
		if (isChildLocked(record.childId) || (record.file !== "" && (!existsSync(record.file) || readChildSettled(record.file) !== undefined))) {
			continue;
		}
		if (latest.event === "started" || latest.event === "resumed") {
			lines.push(`- ${record.childId}: resumeEligible (interrupted while running). Ask the model to resume it with spawn { "resume": "${record.childId}" }.`);
		} else if (latest.event === "failed" && latest.disposition === "resumeEligible") {
			lines.push(`- ${record.childId}: resumeEligible. Ask the model to resume it with spawn { "resume": "${record.childId}" }.`);
		} else if (needsAcknowledgement(record)) {
			lines.push(`- ${record.childId}: remediationRequired. Resolve the cause, then run /spawn-ack ${record.childId}.`);
		} else if (latest.event === "failed" && latest.disposition === "remediationRequired") {
			lines.push(
				`- ${record.childId}: remediationRequired, acknowledged, ready to resume. Ask the model to resume it with spawn { "resume": "${record.childId}" }.`,
			);
		}
	}
	return lines.length === 0 ? undefined : `${lines.length} unfinished spawn ${lines.length === 1 ? "child" : "children"} in this session:\n${lines.join("\n")}`;
}

/** Reports to the user when a UI exists; without one nothing is written or shown. */
export function announceUnfinishedChildren(ctx: ExtensionContext): void {
	const text = reportUnfinishedChildren(ctx);
	if (text !== undefined && ctx.hasUI) {
		ctx.ui.notify(text, "warning");
	}
}
