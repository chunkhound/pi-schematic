/**
 * Child failure dispositions (D7): classification of a non-success child run and the
 * exact result text. A non-success child-run result carries exactly one tag line;
 * success and refusals (D8) carry none.
 */

import { isMutant } from "./mutant.js";

export type SpawnDisposition = "resumeEligible" | "remediationRequired" | "terminal";

const MAX_REASON_CHARS = 300;

/** Billing, auth and quota signals in an error body: the user must fix the account before any retry. */
const REMEDIATION_SIGNAL = /insufficient_quota|quota|billing|credit|payment|invalid_api_key|api key|unauthori[sz]ed|authentication|permission/i;
/** Transport-level failures that carry no HTTP status. */
const TRANSIENT_SIGNAL =
	/^(?:Connection error|terminated|Stream ended without finish_reason)|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|network error|timed? ?out|overloaded|rate limit/i;
const HTTP_STATUS_PREFIX = /^\s*(\d{3})(?:\s|:|$)/;
const RETRYABLE_CLIENT_STATUSES = new Set([408, 425, 429]);

/**
 * Classifies the error text of a failed child turn after pi's own retries finished.
 * Unknown failures fail closed to remediationRequired; they are never resumeEligible.
 */
export function classifyChildError(message: string | undefined): SpawnDisposition {
	const text = message ?? "";
	if (isMutant("M4")) {
		return "resumeEligible";
	}
	const status = HTTP_STATUS_PREFIX.exec(text)?.[1];
	if (status !== undefined) {
		const code = Number(status);
		if (code >= 500) {
			return "resumeEligible";
		}
		if (RETRYABLE_CLIENT_STATUSES.has(code) && !REMEDIATION_SIGNAL.test(text)) {
			return "resumeEligible";
		}
		return "remediationRequired";
	}
	if (REMEDIATION_SIGNAL.test(text)) {
		return "remediationRequired";
	}
	return TRANSIENT_SIGNAL.test(text) ? "resumeEligible" : "remediationRequired";
}

/** Any opening bracket that would start a disposition tag; the renderer owns the only real tag of a result. */
const TAG_OPENING = /\[(?=\s*spawn\s+disposition\b)/gi;

/** Defuses disposition-tag syntax in text that is not the renderer's own tag (reasons, child answers, ids). */
export function neutralizeTagSyntax(text: string): string {
	return text.replace(TAG_OPENING, "(");
}

/** One bounded line for the first line of a disposition result and the ledger `reason`. */
export function summarizeReason(reason: string): string {
	const oneLine = neutralizeTagSyntax(reason).replace(/\s+/g, " ").trim();
	const bounded = oneLine.length > MAX_REASON_CHARS ? `${oneLine.slice(0, MAX_REASON_CHARS)}…` : oneLine;
	return bounded === "" ? "no error message" : bounded;
}

function dispositionTag(disposition: SpawnDisposition, childId: string): string {
	return `[spawn disposition=${disposition} child=${childId}]`;
}

function sentence(reason: string): string {
	const summary = summarizeReason(reason);
	return /[.!?]$/.test(summary) ? summary : `${summary}.`;
}

/** The exact D7 result text of a non-success child run. */
export function renderDispositionText(disposition: SpawnDisposition, childId: string, reason: string): string {
	const tag = isMutant("M19") && disposition === "terminal" ? `[spawn disposition=${disposition} child=${childId}` : dispositionTag(disposition, childId);
	switch (disposition) {
		case "resumeEligible":
			return `Child agent interrupted: ${sentence(reason)}\n${tag}\nWork is saved. To continue, call spawn with { "resume": "${childId}" }.`;
		case "remediationRequired":
			return `Child agent blocked: ${sentence(reason)}\n${tag}\n${isMutant("M11") ? `Call spawn with { "resume": "${childId}" } to retry.` : `The user must resolve billing, then run /spawn-ack ${childId}. Do not retry.`}`;
		case "terminal":
			return `Child agent ended: ${sentence(reason)}\n${tag}\nThis child cannot be resumed. Spawn a fresh child if the work is still needed.`;
	}
}
