/**
 * Per-child resume lock. One child runs at most once at a time; different children are independent,
 * so parallel spawn calls keep working. The lock is process-local and released in a finally.
 */

import { isMutant } from "./mutant.js";

const heldChildIds = new Set<string>();

/** Returns the release function, or undefined when the child is already running. */
export function acquireChildLock(childId: string): (() => void) | undefined {
	if (!isMutant("M6") && heldChildIds.has(childId)) {
		return undefined;
	}
	if (!isMutant("M6")) {
		heldChildIds.add(childId);
	}
	return () => {
		if (!isMutant("M6")) {
			heldChildIds.delete(childId);
		}
	};
}

export function isChildLocked(childId: string): boolean {
	return heldChildIds.has(childId);
}
