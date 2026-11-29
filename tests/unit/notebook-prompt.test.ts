import { expect, test } from "vitest";
import { notebookPagesSection, notebookTopicSection } from "../../notebook/prompt.js";
import { assertPresent } from "../assertions.js";
import { createState } from "../../state.js";

test("frames the active topic with its source", () => {
	const state = createState();
	state.activeNotebookTopic = "oauth";
	state.activeNotebookTopicSource = "human";

	expect(notebookTopicSection(state).render()).toContain("Current topic: `oauth` (human-set).");
});

test("asks for a topic when none is set", () => {
	const state = createState();

	expect(notebookTopicSection(state).render()).toContain("No active notebook topic is set.");
});

test("labels a topic with an unknown source", () => {
	const state = createState();
	state.activeNotebookTopic = "oauth";
	state.activeNotebookTopicSource = null;

	expect(notebookTopicSection(state).render()).toContain("(unknown-set)");
});

test("lists notebook pages sorted by name", () => {
	const state = createState();
	state.notebookPages.set("a", "a summary");
	state.notebookPages.set("B", "B summary");

	const rendered = notebookPagesSection(state).render();
	assertPresent(rendered, "the pages section renders");
	const listing = rendered.split("\n").filter((line) => line.startsWith("  "));

	expect(listing).toStrictEqual(["  B: B summary", "  a: a summary"]);
});

test("lists only the first line of each page", () => {
	const state = createState();
	state.notebookPages.set("alpha", "summary line\nsecond line");

	const body = notebookPagesSection(state).render();
	assertPresent(body, "the pages section renders");

	expect(body).toContain("alpha: summary line");
	expect(body).not.toContain("second line");
});

test("truncates a page summary with an ellipsis marker", () => {
	const state = createState();
	state.notebookPages.set("alpha", "x".repeat(81));

	const rendered = notebookPagesSection(state).render();
	assertPresent(rendered, "the pages section renders");
	const line = rendered.split("\n").find((l) => l.startsWith("  alpha: "));

	expect(line).toBe(`  alpha: ${"x".repeat(77)}...`);
});

test("truncates at a complete Unicode code point", () => {
	const state = createState();
	state.notebookPages.set("alpha", "x".repeat(76) + "😀abc");

	const rendered = notebookPagesSection(state).render();
	assertPresent(rendered, "the pages section renders");
	const line = rendered.split("\n").find((l) => l.startsWith("  alpha: "));

	// 76 x's put the emoji's second surrogate unit at the cut position; the
	// preview must not split the pair, so it keeps the first 76 chars.
	expect(line).toBe(`  alpha: ${"x".repeat(76)}...`);
	expect(line).not.toMatch(/[\uD800-\uDFFF]/);
});

test("omits the pages section when the notebook is empty", () => {
	const state = createState();

	expect(notebookPagesSection(state).render()).toBeUndefined();
});
