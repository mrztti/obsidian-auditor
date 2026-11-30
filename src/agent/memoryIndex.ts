import type { EmbeddingsModel } from 'vectra/browser';
import type { AgentMemoryItem } from '../settings';

const cosine = (a: number[], b: number[]): number => {
	let dot = 0;
	let na = 0;
	let nb = 0;
	const n = Math.min(a.length, b.length);
	for (let i = 0; i < n; i++) {
		dot += a[i]! * b[i]!;
		na += a[i]! * a[i]!;
		nb += b[i]! * b[i]!;
	}
	return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
};

/**
 * Semantic (embedding) retrieval over agent memory items. Memory items are immutable once written
 * (a correction writes a new item and marks the old one superseded), so an item's vector is computed
 * once, lazily, and kept in memory keyed by item id — it is deliberately NOT persisted to
 * `agent-memory.json`, which would bloat that file for a vector that is cheap to recompute.
 */
export class MemoryIndex {
	private vectors = new Map<string, number[]>();

	constructor(private embeddings: EmbeddingsModel) {}

	private static textOf(item: AgentMemoryItem): string {
		return `${item.category}: ${item.content}\nSource: ${item.provenance}`;
	}

	/**
	 * Ranks `items` by semantic similarity to `query`, best first, with no cut-off — how many to keep
	 * is the caller's (ultimately the agent's) decision. Returns `null` when embedding is unavailable
	 * (no API key, rate-limited, network) so the caller can fall back to keyword matching rather than
	 * silently returning nothing.
	 */
	async rank(query: string, items: AgentMemoryItem[]): Promise<{ item: AgentMemoryItem; score: number }[] | null> {
		if (items.length === 0) return [];
		try {
			const missing = items.filter((m) => !this.vectors.has(m.id));
			const toEmbed = [query, ...missing.map((m) => MemoryIndex.textOf(m))];
			const res = await this.embeddings.createEmbeddings(toEmbed);
			if (res.status !== 'success' || !res.output || res.output.length !== toEmbed.length) return null;
			const queryVec = res.output[0]!;
			missing.forEach((m, i) => this.vectors.set(m.id, res.output![i + 1]!));
			return items
				.map((item) => ({ item, score: cosine(queryVec, this.vectors.get(item.id)!) }))
				.sort((a, b) => b.score - a.score);
		} catch {
			return null;
		}
	}
}
