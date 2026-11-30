// Session resets delivered synchronously from inside another action (a reset racing work that is
// already in flight, such as a child callback or writes queued on the notebook write lock). Every
// schematic session handler is synchronous, so no continuation of the racing work runs in between.

import { getHandlers } from "../../unit/test-host.js";
import type { PiWorld } from "../world.js";

/** `/new` as pi delivers it: `session_shutdown` (new), replacement by the next session, `session_start` (new). */
export function resetNow(world: PiWorld): void {
	const outgoing = world.ctx();
	for (const handler of getHandlers(world.pi, "session_shutdown")) {
		void handler({ type: "session_shutdown", reason: "new" }, outgoing);
	}
	world.replaceSession();
	const incoming = world.ctx();
	for (const handler of getHandlers(world.pi, "session_start")) {
		void handler({ type: "session_start", reason: "new" }, incoming);
	}
}

/** `/tree` to the root: move the leaf, then deliver `session_tree`. */
function navigateRootNow(world: PiWorld): void {
	const manager = world.sessionManager;
	const oldLeafId = manager.getLeafId();
	manager.resetLeaf();
	const ctx = world.ctx();
	for (const handler of getHandlers(world.pi, "session_tree")) {
		void handler({ type: "session_tree", newLeafId: manager.getLeafId(), oldLeafId }, ctx);
	}
}

/** Deliver the reset a `whileQueued` argument names (`new` or `tree`), synchronously. */
export function deliverResetNow(world: PiWorld, kind: unknown, act: string): void {
	if (kind === "new") {
		resetNow(world);
	} else if (kind === "tree") {
		navigateRootNow(world);
	} else {
		throw new Error(`${act}: whileQueued must be "new" or "tree", got ${JSON.stringify(kind)}`);
	}
}
