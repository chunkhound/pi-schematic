import { utimesSync } from "node:fs";
import { utimes } from "node:fs/promises";

/** Fixed future mtime (2100-01-01) that guarantees the frontmatter cache re-reads an edited file. */
const FORCED_REREAD_MTIME_MS = 4_102_444_800_000;

export async function bumpMtimeForCacheReread(filePath: string): Promise<void> {
	await utimes(filePath, new Date(0), new Date(FORCED_REREAD_MTIME_MS));
}

export function bumpMtimeForCacheRereadSync(filePath: string): void {
	utimesSync(filePath, new Date(0), new Date(FORCED_REREAD_MTIME_MS));
}
