import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { repoRootFromScript } from "./compat-process.mjs";

// audit-ci treats a missing expiry as active indefinitely and never reads notes, so expiry and rationale must be gated here.
const EXPECTED_SCHEMA = "https://github.com/IBM/audit-ci/raw/main/docs/schema.json";
const KEY_PATTERN = /^GHSA-[a-z0-9-]+(\|[^|>]+(>[^|>]+)*)?$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRealDate(value) {
	return new Date(`${value}T00:00:00Z`).toJSON()?.slice(0, 10) === value;
}

function checkExpiry(key, entry, today, violations) {
	if (!("expiry" in entry)) {
		violations.push(`${key}: missing expiry; audit-ci keeps expiry-less entries active indefinitely`);
	} else if (typeof entry.expiry !== "string" || !DATE_PATTERN.test(entry.expiry)) {
		violations.push(`${key}: expiry must be a YYYY-MM-DD date`);
	} else if (!isRealDate(entry.expiry)) {
		violations.push(`${key}: expiry ${entry.expiry} is not a real calendar date`);
	} else if (entry.expiry <= today) {
		violations.push(`${key}: expiry ${entry.expiry} must be strictly after today (${today}); audit-ci deactivates entries on the expiry day`);
	}
}

function checkEntryValue(key, value, today, violations) {
	if (!KEY_PATTERN.test(key)) {
		violations.push(`${key}: malformed allowlist key; expected GHSA-<id> with an optional |path>path scope`);
	}
	if (!isRecord(value)) {
		violations.push(`${key}: entry value must be an object with active, expiry and notes`);
		return;
	}
	if (value.active !== true) {
		violations.push(`${key}: active must be exactly true`);
	}
	checkExpiry(key, value, today, violations);
	if (typeof value.notes !== "string" || value.notes.trim() === "") {
		violations.push(`${key}: notes must be a non-empty removal condition`);
	}
}

function checkEntry(entry, today, violations) {
	if (typeof entry === "string") {
		violations.push(`${entry}: string shorthand carries no expiry; use an object with active, expiry and notes`);
		return;
	}
	if (!isRecord(entry)) {
		violations.push(`allowlist entry must be an object with exactly one GHSA key, got ${JSON.stringify(entry)}`);
		return;
	}
	const keys = Object.keys(entry);
	if (keys.length !== 1) {
		violations.push(`allowlist entry must have exactly one key, got ${keys.join(", ") || "(none)"}`);
	}
	for (const key of keys) {
		checkEntryValue(key, entry[key], today, violations);
	}
}

/** Parses audit-ci.jsonc: full-line // comments are stripped, inline comment text is not supported. */
export function parseAuditAllowlistConfig(text) {
	const json = text
		.split("\n")
		.filter((line) => !line.trimStart().startsWith("//"))
		.join("\n");
	return JSON.parse(json);
}

/** Returns every allowlist invariant violation for `today` (YYYY-MM-DD, UTC); an empty array means valid. */
export function validateAuditAllowlist(config, today) {
	const violations = [];
	if (!isRecord(config)) {
		return ["audit allowlist config must be a JSON object"];
	}
	if (config.$schema !== EXPECTED_SCHEMA) {
		violations.push(`$schema: must be exactly ${EXPECTED_SCHEMA}`);
	}
	if (config.moderate !== true) {
		violations.push("moderate: must be exactly true");
	}
	if (!Array.isArray(config.allowlist)) {
		violations.push("allowlist: must be an array");
		return violations;
	}
	for (const entry of config.allowlist) {
		checkEntry(entry, today, violations);
	}
	return violations;
}

function runCheck() {
	const root = repoRootFromScript(import.meta.url);
	const today = new Date().toISOString().slice(0, 10);
	const config = parseAuditAllowlistConfig(readFileSync(join(root, "audit-ci.jsonc"), "utf8"));
	const violations = validateAuditAllowlist(config, today);
	if (violations.length > 0) {
		process.stderr.write(`audit allowlist check failed on ${today}:\n${violations.map((violation) => `- ${violation}`).join("\n")}\n`);
		process.exitCode = 1;
		return;
	}
	process.stdout.write(`audit allowlist OK: ${config.allowlist.length} entries valid on ${today}\n`);
}

const isMain = import.meta.url === pathToFileURL(process.argv[1] ?? "").href;
if (isMain) {
	runCheck();
}
