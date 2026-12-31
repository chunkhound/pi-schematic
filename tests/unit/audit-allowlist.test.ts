import { expect, test } from "vitest";
import { parseAuditAllowlistConfig, validateAuditAllowlist } from "../../scripts/check-audit-allowlist.mjs";

const TODAY = "2026-12-30";
const KEY = "GHSA-rfgr-cjwv-66j6|@earendil-works/pi-coding-agent>semver";
const SCHEMA = "https://github.com/IBM/audit-ci/raw/main/docs/schema.json";

interface EntryValue {
	active: boolean;
	expiry?: string;
	notes: string;
}

function validValue(overrides: Partial<EntryValue> = {}): EntryValue {
	return { active: true, expiry: "2027-03-01", notes: "remove when the host ships a fix", ...overrides };
}

function configWith(entry: unknown, overrides: Record<string, unknown> = {}): unknown {
	return { $schema: SCHEMA, moderate: true, allowlist: [entry], ...overrides };
}

function violationsOf(config: unknown): string {
	return validateAuditAllowlist(config, TODAY).join("\n");
}

test("audit allowlist: a valid entry passes", () => {
	expect(validateAuditAllowlist(configWith({ [KEY]: validValue() }), TODAY)).toEqual([]);
});

test("audit allowlist: missing expiry fails", () => {
	const value: EntryValue = validValue();
	delete value.expiry;
	expect(violationsOf(configWith({ [KEY]: value }))).toContain(KEY);
});

test("audit allowlist: expired and same-day expiry fail", () => {
	expect(violationsOf(configWith({ [KEY]: validValue({ expiry: "2026-12-29" }) }))).toContain(KEY);
	expect(violationsOf(configWith({ [KEY]: validValue({ expiry: TODAY }) }))).toContain(KEY);
});

test("audit allowlist: a non-existent calendar date fails", () => {
	expect(violationsOf(configWith({ [KEY]: validValue({ expiry: "2027-02-30" }) }))).toContain(KEY);
});

test("audit allowlist: empty notes fail", () => {
	expect(violationsOf(configWith({ [KEY]: validValue({ notes: "  " }) }))).toContain(KEY);
});

test("audit allowlist: active false fails", () => {
	expect(violationsOf(configWith({ [KEY]: validValue({ active: false }) }))).toContain(KEY);
});

test("audit allowlist: string shorthand fails", () => {
	expect(violationsOf(configWith(KEY))).toContain(KEY);
});

test("audit allowlist: reports every violation across malformed entries and config", () => {
	const otherKey = "GHSA-aaaa-bbbb-cccc";
	const entries = [{ [KEY]: validValue({ notes: "" }), [otherKey]: validValue({ active: false }) }, "GHSA-example"];
	const violations = validateAuditAllowlist({ $schema: "wrong", moderate: true, allowlist: entries }, TODAY);
	expect(violations).toEqual(
		expect.arrayContaining([
			expect.stringContaining("$schema:"),
			expect.stringContaining(`exactly one key, got ${KEY}, ${otherKey}`),
			expect.stringContaining(`${KEY}: notes`),
			expect.stringContaining(`${otherKey}: active`),
			expect.stringContaining("GHSA-example: string shorthand"),
		]),
	);
});

test("audit allowlist: a malformed key fails", () => {
	expect(violationsOf(configWith({ semver: validValue() }))).toContain("semver");
});

test("audit allowlist: moderate false fails", () => {
	expect(violationsOf(configWith({ [KEY]: validValue() }, { moderate: false }))).toContain("moderate");
});

test("audit allowlist: strips only full-line // comments", () => {
	const json = JSON.stringify(configWith({ [KEY]: validValue() }));
	expect(parseAuditAllowlistConfig(`  // header\n${json}\n// footer`)).toEqual(JSON.parse(json));
	expect(() => parseAuditAllowlistConfig(`${json} // inline`)).toThrow(SyntaxError);
});
