// The pi deterministic adapter's action registry. A family owner adds a module beside this one
// exporting `Record<string, ActionHandler>` and spreads it here; names must stay unique.

import type { ActionHandler } from "../world.js";
import { COMMON_ACTIONS } from "./common.js";
import { HANDOFF_ACTIONS } from "./handoff.js";
import { SPAWN_ACTIONS } from "./spawn.js";

const families: Record<string, ActionHandler>[] = [COMMON_ACTIONS, HANDOFF_ACTIONS, SPAWN_ACTIONS];

function merge(registries: Record<string, ActionHandler>[]): Record<string, ActionHandler> {
	const merged: Record<string, ActionHandler> = {};
	for (const registry of registries) {
		for (const [name, handler] of Object.entries(registry)) {
			if (Object.hasOwn(merged, name)) {
				throw new Error(`Duplicate conformance action ${name}`);
			}
			merged[name] = handler;
		}
	}
	return merged;
}

export const ACTIONS: Readonly<Record<string, ActionHandler>> = merge(families);
