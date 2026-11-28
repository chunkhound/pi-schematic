/**
 * /handoff command for the pi-schematic extension.
 *
 * Stores the human direction as the successor's instruction, then asks the LLM to
 * prepare this context for the cut: curate the notebook and supply the remaining
 * situational context. The handoff tool stages the cut; handoff/boundary.ts writes it
 * at the end of the turn.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { HANDOFF_COMMAND_BUSY, HANDOFF_REQUESTED_STATUS, HANDOFF_REQUIRED_STATUS } from "./copy.js";
import { isHandoffEligible } from "./eligibility.js";
import { asPromise } from "../as-promise.js";
import { READONLY_HANDOFF_EXCEPTION_NOTIFICATION, buildReadonlyHandoffCommandNotice } from "../notifications.js";
import type { SchematicState } from "../state.js";
import { STATUS_KEY_HANDOFF } from "../tui.js";
import { MAX_HANDOFF_ATTEMPTS } from "../watchdog.js";
import { emitFacts } from "../events.js";
import { createRequestedHandoff, requestStartFact, requestTerminalFact } from "./events.js";

export function registerHandoffCommand(pi: ExtensionAPI, state: SchematicState): void {
	pi.registerCommand("handoff", {
		description:
			"Store the next context's instruction verbatim from your direction, have the LLM " +
			"curate the notebook and supply the remaining context, then perform the handoff automatically.",

		handler: (direction, ctx) =>
			asPromise(() => {
				if (!direction.trim()) {
					if (ctx.hasUI) {
						ctx.ui.notify("Usage: /handoff <direction>", "error");
					}
					return;
				}

				if (state.stagedHandoff) {
					throw new Error(HANDOFF_COMMAND_BUSY);
				}
				const replaced = state.pendingRequestedHandoff;
				const request = createRequestedHandoff(ctx, direction, "command", MAX_HANDOFF_ATTEMPTS);
				state.pendingRequestedHandoff = request;
				// The usage sample this command already reads for its status, if any (A5: else null).
				let eligible: boolean | null = null;
				try {
					eligible = requestHandoff(pi, ctx, state, direction);
				} finally {
					// A1: the replaced request ends before the new one starts; both after the replacement is installed.
					emitFacts([
						requestTerminalFact(state, replaced, { action: "cleared", clearCause: "replaced" }, eligible),
						requestStartFact(state, request, eligible),
					]);
				}
			}),
	});
}

/** The command's user-facing reactions to a stored request; returns the eligibility it sampled, or null. */
function requestHandoff(pi: ExtensionAPI, ctx: ExtensionCommandContext, state: SchematicState, direction: string): boolean | null {
	let eligible: boolean | null = null;
	if (ctx.hasUI && state.readonlyEnabled) {
		ctx.ui.notify(READONLY_HANDOFF_EXCEPTION_NOTIFICATION, "info");
	}

	// Show live progress indicator in footer
	if (ctx.hasUI && ctx.ui.theme) {
		eligible = isHandoffEligible(ctx.getContextUsage());
		const status = eligible ? HANDOFF_REQUIRED_STATUS : HANDOFF_REQUESTED_STATUS;
		ctx.ui.setStatus(STATUS_KEY_HANDOFF, ctx.ui.theme.fg("accent", status));
	}

	const readonlyNotice = state.readonlyEnabled
		? buildReadonlyHandoffCommandNotice()
		: "\n\nA real handoff is required in the current session. Do not continue normal work instead.";

	pi.sendUserMessage(
		`Handoff requested. The next context will execute this instruction verbatim:
<next-instruction>
${direction}
</next-instruction>

Do NOT start this instruction. This context is discarded at compaction, so acting on it now is wasted.

Preparation duties for this context:
1. Curate the notebook for what the instruction needs: refresh non-recoverable knowledge (user guidance, decisions, design, task scope) and discard pages holding only recoverable code facts.
2. Call the handoff tool with \`context\`: the situational context still missing from the notebook — current state, blockers, unresolved questions, failed paths worth avoiding, and the concrete next step. Do NOT repeat the instruction; it is already stored and will be delivered verbatim.${readonlyNotice}`,
		ctx.isIdle() ? undefined : { deliverAs: "followUp" },
	);
	return eligible;
}
