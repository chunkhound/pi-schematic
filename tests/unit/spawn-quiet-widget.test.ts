import { expect, test } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createQuietWidget, summarizeQuiet } from "../../spawn/quiet-widget.js";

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

test("the widget component truncates to the render width instead of wrapping", () => {
	const component = createQuietWidget("◐ 2 of 3 children quiet · b 7m +1 · /spawn-status for details");
	for (const width of [40, 20]) {
		const lines = component.render(width);
		expect(lines).toHaveLength(1);
		expect(visibleWidth(lines[0] ?? "")).toBeLessThanOrEqual(width);
		expect(lines[0]).toContain("◐ 2 of 3");
	}
});
