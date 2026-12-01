/** Usage and stats of a child session, summed the way pi sums a session's usage. */

import type { Usage } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

export interface ChildAccounting {
	usage: Usage;
	/** Absent when the child's entries could not be read or summed. */
	stats?: Record<string, number>;
}

function emptyChildUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/**
 * Mirrors pi-coding-agent's unexported combineUsage: the optional token splits appear only once some usage reports them.
 * This copy and the entry walk in collectChildAccounting follow Pi's own session usage sum. A Pi upgrade that changes
 * the usage fields or the entry kinds that carry usage must update both; the test "real child usage matches the
 * session stats across assistant, tool result, usage, compaction and branch-summary entries" checks them against Pi.
 */
function combineUsage(first: Usage, second: Usage): Usage {
	return {
		input: first.input + second.input,
		output: first.output + second.output,
		cacheRead: first.cacheRead + second.cacheRead,
		cacheWrite: first.cacheWrite + second.cacheWrite,
		...(first.cacheWrite1h !== undefined || second.cacheWrite1h !== undefined ? { cacheWrite1h: (first.cacheWrite1h ?? 0) + (second.cacheWrite1h ?? 0) } : {}),
		...(first.reasoning !== undefined || second.reasoning !== undefined ? { reasoning: (first.reasoning ?? 0) + (second.reasoning ?? 0) } : {}),
		totalTokens: first.totalTokens + second.totalTokens,
		cost: {
			input: first.cost.input + second.cost.input,
			output: first.cost.output + second.cost.output,
			cacheRead: first.cost.cacheRead + second.cost.cacheRead,
			cacheWrite: first.cost.cacheWrite + second.cost.cacheWrite,
			total: first.cost.total + second.cost.total,
		},
	};
}

function statsOf(usage: Usage, turns: number): Record<string, number> {
	return {
		inputTokens: usage.input,
		outputTokens: usage.output,
		cacheReadTokens: usage.cacheRead,
		cacheWriteTokens: usage.cacheWrite,
		// Provider-reported usage.totalTokens may differ from Pi's four-field session-stat projection.
		totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
		cost: usage.cost.total,
		turns,
	};
}

/** `skipEntries` leaves out the entries earlier invocations of a resumed child already reported to the parent. */
export function collectChildAccounting(session: Pick<AgentSession, "sessionManager">, skipEntries = 0): ChildAccounting {
	// Degraded on purpose: the child's answer or failure text is worth more than its
	// accounting, so an entry list that cannot be read or summed counts as zero usage
	// and the result reports statsUnavailable instead of losing that text.
	try {
		let usage = emptyChildUsage();
		let assistantTurns = 0;
		for (const entry of session.sessionManager.getEntries().slice(skipEntries)) {
			if (entry.type === "usage") {
				if (entry.usage) {
					usage = combineUsage(usage, entry.usage);
				}
			} else if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage) {
				usage = combineUsage(usage, entry.usage);
			} else if (entry.type === "message") {
				const message = entry.message;
				if (message.role === "assistant") {
					assistantTurns++;
					if (message.usage) {
						usage = combineUsage(usage, message.usage);
					}
				} else if (message.role === "toolResult" && message.usage) {
					usage = combineUsage(usage, message.usage);
				}
			}
		}
		return { usage, stats: statsOf(usage, assistantTurns) };
	} catch {
		return { usage: emptyChildUsage() };
	}
}
