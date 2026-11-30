import { expect, test } from "vitest";
import { summarizeQuiet } from "../../spawn/quiet-widget.js";

test("hidden when nobody is quiet", () => {
	expect(summarizeQuiet([{ label: "a", quietMs: 1000, quiet: false }], 1)).toBeUndefined();
});

test("names the longest-quiet child and +N", () => {
	const summary = summarizeQuiet(
		[
			{ label: "a", quietMs: 300000, quiet: true },
			{ label: "b", quietMs: 420000, quiet: true },
			{ label: "c", quietMs: 1, quiet: false },
		],
		3,
	);
	expect(summary).toBe("◐ 2 of 3 children quiet · b 7m +1 · /spawn-status for details");
});
