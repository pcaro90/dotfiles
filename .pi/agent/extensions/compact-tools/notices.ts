import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export type Assistant = Extract<AgentMessage, { role: "assistant" }>;
export type CacheReadPrice = (provider: string, model: string) => number;

/**
 * Mirrors Pi's visible cache-miss notice (cache-stats.js detectMiss plus the 20k-token/$0.10
 * display threshold, unchanged through Pi 1.8) using public session/model data: those helpers
 * are not exported to extensions. A setting being enabled is not itself a visible boundary.
 *
 * Incremental: catchUp() only reads entries appended since its last call, so
 * checking each new message does not rescan the whole session.
 */
export class CacheNotices {
	private previous?: { promptTokens: number; reportedCache: boolean };
	private cursor = 0;
	// A message checked at message_end is not counted again when its entry is persisted (and vice versa).
	private results = new WeakMap<Assistant, boolean>();

	constructor(private readPrice: CacheReadPrice) {}

	/** Observes new entries and returns the assistant messages among them that show a notice. */
	catchUp(entries: readonly SessionEntry[]): Set<Assistant> {
		const visible = new Set<Assistant>();
		for (; this.cursor < entries.length; this.cursor++) {
			const entry = entries[this.cursor];
			if (entry.type === "compaction" || entry.type === "branch_summary") {
				this.previous = undefined;
			} else if (entry.type === "usage" && entry.kind === "cache_warm") {
				const usage = entry.usage;
				const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
				if (promptTokens > 0) this.previous = { promptTokens, reportedCache: true };
			} else if (entry.type === "message" && entry.message.role === "assistant" && !this.results.has(entry.message) && this.assistant(entry.message)) {
				visible.add(entry.message);
			}
		}
		return visible;
	}

	/** Whether a message that follows `entries` shows a notice. */
	check(entries: readonly SessionEntry[], message: Assistant): boolean {
		this.catchUp(entries);
		return this.assistant(message);
	}

	private assistant(message: Assistant): boolean {
		const known = this.results.get(message);
		if (known !== undefined) return known;
		const usage = message.usage;
		if (!usage) return false;
		const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
		const previous = this.previous;
		let visible = false;
		if (previous && promptTokens > 0 && (usage.cacheRead + usage.cacheWrite > 0 || previous.reportedCache)) {
			const missedTokens = Math.min(previous.promptTokens, promptTokens) - usage.cacheRead;
			if (missedTokens > 1024) {
				const paidTokens = usage.input + usage.cacheWrite;
				const paidRate = paidTokens > 0 ? (usage.cost.input + usage.cost.cacheWrite) / paidTokens : 0;
				const readRate = usage.cacheRead > 0 ? usage.cost.cacheRead / usage.cacheRead : this.readPrice(message.provider, message.model) / 1_000_000;
				const missedCost = missedTokens * Math.max(0, paidRate - readRate);
				visible = missedTokens >= 20_000 || missedCost >= 0.1;
			}
		}
		if (promptTokens > 0) {
			this.previous = { promptTokens, reportedCache: (previous?.reportedCache ?? false) || usage.cacheRead + usage.cacheWrite > 0 };
		}
		this.results.set(message, visible);
		return visible;
	}
}

/** Diagnostics that list reasoning a provider withheld, as in Pi's REASONING_DROP_DIAGNOSTICS (not exported). */
const REASONING_DROPS = new Map([["anthropic_input_transformations", "thinking_dropped"], ["openai_input_transformations", "reasoning"]]);

function droppedReasoning(message: Assistant): { type: string; count: number } | undefined {
	for (const diagnostic of message.diagnostics ?? []) {
		const droppedType = REASONING_DROPS.get(diagnostic.type);
		const transformations = diagnostic.details?.transformations;
		if (!droppedType || !Array.isArray(transformations)) continue;
		const count = transformations.filter((item) => item && typeof item === "object" && item.type === droppedType).length;
		if (count) return { type: diagnostic.type, count };
	}
	return undefined;
}

/** Pi shows this notice live only (not when it rebuilds the transcript), and only for new losses. */
export function hasReasoningDropNotice(branch: readonly SessionEntry[], message: Assistant): boolean {
	const dropped = droppedReasoning(message);
	if (!dropped) return false;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "message" && entry.message.role === "assistant" && entry.message !== message) {
			const previous = droppedReasoning(entry.message);
			return !(previous?.type === dropped.type && dropped.count <= previous.count);
		}
	}
	return true;
}

export function canShowAssistantNotice(message: Assistant): boolean {
	return message.stopReason !== "error" && message.stopReason !== "aborted";
}
