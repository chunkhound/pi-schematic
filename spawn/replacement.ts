/**
 * Marks parent sessions that are about to be replaced (/new, resume, fork). pi announces the replacement
 * before it aborts the running turn, so a child that the abort cuts off can be told apart from one the user
 * aborted with Esc: the first is terminal (its parent session is gone), the second stays resumeEligible.
 *
 * pi awaits every `session_before_*` handler (any of them may take arbitrarily long, or cancel) before it aborts
 * the turn, and tells extensions nothing when the replacement is cancelled. So the mark cannot be timed out: it
 * lives as long as the turn that was running at the announcement. A committed replacement aborts that turn, and
 * every outcome ends it: `agent_end` (the turn finished, whether or not the replacement was cancelled), `agent_start`
 * (a new turn means the session survived) and `session_shutdown` (the session is gone).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const replacing = new WeakSet();

export function registerSessionReplacementGuard(pi: Pick<ExtensionAPI, "on">): void {
	const mark = (_event: unknown, ctx: { sessionManager: object }): void => {
		replacing.add(ctx.sessionManager);
	};
	const clear = (_event: unknown, ctx: { sessionManager: object }): void => {
		replacing.delete(ctx.sessionManager);
	};
	pi.on("session_before_switch", mark);
	pi.on("session_before_fork", mark);
	pi.on("agent_start", clear);
	pi.on("agent_end", clear);
	pi.on("session_shutdown", clear);
}

/** True from the replacement announcement until the turn that was running then ends, or the session is gone. */
export function isSessionReplacing(sessionManager: object): boolean {
	return replacing.has(sessionManager);
}
