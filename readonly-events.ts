/**
 * Public `schematic:readonly` and `schematic:readonly_guard` facts (contract pi-events/v1, issue #119).
 *
 * - `readonly` changes: `/readonly` (`command`), the shortcut (`shortcut`) and deferred frontmatter
 *   (`frontmatter`) emit when the value changes; session-start and `/tree` restoration emit at most
 *   one final-posture fact (contract §3.6 and §5, `readonlyRestorationFact`).
 * - `readonly_guard`: one fact per actual guard decision (write/edit/powershell blocks and every
 *   bash decision, parent tool_call hook and readonly child bash wrapper). A readonly-blocked
 *   `handoff` is reported only as the handoff refusal; tools filtered out of a child emit nothing.
 *
 * No command text, path or reason text is emitted.
 */

import { emitPublic, eventAttribution, eventSessionId, publicFact, NO_FACT, type ChildEventContext, type PublicFact, type SessionSource } from "./events.js";
import { probedOsSandboxBackend, type OsSandboxBackend } from "./os-sandbox.js";
import type { ReadonlyBashBlockKind, ReadonlyBashGuardResult } from "./readonly-bash.js";
import type { SchematicState } from "./state.js";

/** A readonly change by `/readonly`, the shortcut, or deferred frontmatter; call only when the value changed. */
export function emitReadonlyChange(state: SchematicState, ctx: SessionSource, source: "command" | "shortcut" | "frontmatter", previous: boolean): void {
	const pendingHandoffRequest = state.pendingRequestedHandoff !== null;
	const sessionId = eventSessionId(ctx);
	emitPublic(
		state,
		"schematic:readonly",
		previous
			? { sessionId, source, enabled: false, previous: true, pendingHandoffRequest }
			: { sessionId, source, enabled: true, previous: false, pendingHandoffRequest },
	);
}

/**
 * The final-posture restoration fact of a session start or `/tree` (contract §3.6): `previous` is the
 * posture on entry (before any reset), `restored` the final value and its authority. Emits when they
 * differ, or at session start when the final value is enabled; nothing otherwise.
 */
export function readonlyRestorationFact(
	state: SchematicState,
	ctx: SessionSource,
	previous: boolean,
	restored: { enabled: boolean; source: "branch" | "flag" },
	atSessionStart: boolean,
): PublicFact {
	if (previous === restored.enabled && !(atSessionStart && restored.enabled)) {
		return NO_FACT;
	}
	const sessionId = eventSessionId(ctx);
	const pendingHandoffRequest = state.pendingRequestedHandoff !== null;
	if (!restored.enabled) {
		return publicFact(state, "schematic:readonly", { sessionId, source: "branch", enabled: false, previous: true, pendingHandoffRequest });
	}
	return publicFact(state, "schematic:readonly", { sessionId, source: restored.source, enabled: true, previous, pendingHandoffRequest });
}

type GuardEnforcement = { enforcement: "classifier_only" } | { enforcement: "os_sandbox"; sandbox: OsSandboxBackend };

function enforcementOf(backend: OsSandboxBackend | null | undefined): GuardEnforcement {
	// Unprobed means only the tool/classifier gate has been used, not that an OS sandbox is
	// unavailable. v1 has no unknown enum: report that observed posture without probing (contract §3.6).
	return backend === null || backend === undefined ? { enforcement: "classifier_only" } : { enforcement: "os_sandbox", sandbox: backend };
}

/** A parent readonly block of write, edit or powershell at the tool boundary. */
export function emitReadonlyToolBlock(state: SchematicState, ctx: SessionSource, tool: "write" | "edit" | "powershell"): void {
	emitPublic(state, "schematic:readonly_guard", {
		...eventAttribution(ctx, undefined),
		tool,
		decision: "block",
		blockKind: "tool",
		...enforcementOf(probedOsSandboxBackend()),
	});
}

/**
 * One readonly bash guard decision (`decideReadonlyBashGuard`), parent (`eventContext` undefined)
 * or child. The backend is the one that decision used (its availability probe already ran).
 */
export function emitReadonlyBashGuard(
	owner: object,
	ctx: SessionSource | undefined,
	eventContext: ChildEventContext | undefined,
	decision: { result: ReadonlyBashGuardResult; blockKind: ReadonlyBashBlockKind | null },
): void {
	const who = eventAttribution(ctx, eventContext);
	const backend = probedOsSandboxBackend();
	switch (decision.result.action) {
		case "allow":
			emitPublic(owner, "schematic:readonly_guard", { ...who, tool: "bash", decision: "allow", enforcement: "classifier_only" });
			return;
		case "sandbox":
			if (backend !== null && backend !== undefined) {
				emitPublic(owner, "schematic:readonly_guard", { ...who, tool: "bash", decision: "sandbox", enforcement: "os_sandbox", sandbox: backend });
			}
			return;
		case "block":
			emitPublic(owner, "schematic:readonly_guard", {
				...who,
				tool: "bash",
				decision: "block",
				blockKind: decision.blockKind ?? "classifier",
				...enforcementOf(backend),
			});
	}
}
