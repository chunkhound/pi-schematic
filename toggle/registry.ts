/**
 * Aggregate of concrete toggle features, in registration order.
 *
 * Imported only by the composition root (`index.ts` entry default)
 * and by tests. Inner consumers take `features` as a required
 * parameter and never import this module.
 */

import type { ToggleFeature } from "./feature.js";
import { readonlyFeature } from "./readonly.js";
import { soloFeature } from "./solo.js";

export const toggleFeatures: readonly ToggleFeature[] = [readonlyFeature, soloFeature];
