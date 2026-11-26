import type AuditorPlugin from '../main';
import type { StoreKind } from '../main';
import type { SearchResult } from '../vectorStore';
import { ResearchCache } from '../agent/researchCache';
import type { AgentBus, AgentMessage } from './bus';
import { TaskQueue } from './taskQueue';

export interface ReaderDocument {
	path: string;
	location: string;
	score: number;
	text: string;
}

const label = (r: SearchResult): string => (r.page !== undefined ? `(p. ${r.page})` : r.line !== undefined ? `(L${r.line})` : '');

/** Used only when the requesting writer doesn't specify a `limit` — the writer decides how many it needs. */
const DEFAULT_RESULTS_PER_STORE = 15;

/**
 * A specialist "reader" agent: not a model-driven loop, since its job — "which documents does this
 * topic map to" — is a deterministic retrieval task, not something that benefits from reasoning.
 * Listens on the shared `AgentBus` for requests addressed to its `agentId`, checks the
 * shared research cache first (so a repeat request for the same topic is instant and doesn't
 * re-query the vector store), else searches the configured stores and caches what it found —
 * always returning every matching document, never just the top one.
 */
export class ReaderAgent {
	/** One task per incoming request, titled by topic — lets the graph view show what this reader has handled/is handling without parsing the bus feed. */
	readonly tasks = new TaskQueue<string>();
	private unsubscribe: (() => void) | null = null;

	constructor(private plugin: AuditorPlugin, readonly agentId: string, private storeKinds: StoreKind[], private bus: AgentBus) {
	}

	start(): void {
		this.unsubscribe = this.bus.subscribe((msg) => {
			if (msg.to === this.agentId && msg.kind === 'request') void this.handle(msg);
		});
	}

	stop(): void {
		this.unsubscribe?.();
		this.unsubscribe = null;
	}

	/** One-paragraph status for the graph view — see `graphView.ts`'s per-node summary panel. */
	getSummary(): string {
		const tasks = this.tasks.list();
		const done = tasks.filter((t) => t.status === 'done').length;
		const recent = tasks.slice(-3).map((t) => `"${t.payload}" (${t.status})`).join(', ') || 'no requests yet';
		return `Searches ${this.storeKinds.join('/')} for topics writers ask about, caching topic → document lookups so repeats are instant. Handled ${done} of ${tasks.length} request(s) so far. Recent: ${recent}.`;
	}

	private normalizedTopic(topic: string): string {
		return topic.trim().toLowerCase();
	}

	private async search(topic: string, limit: number): Promise<ReaderDocument[]> {
		const perStore = await Promise.all(
			this.storeKinds.map((kind) => this.plugin.storeFor(kind).search(topic, limit).catch(() => [] as SearchResult[])),
		);
		return perStore
			.flat()
			.sort((a, b) => b.score - a.score)
			.map((r) => ({ path: r.sourcePath, location: `${r.sourcePath} ${label(r)}`.trim(), score: r.score, text: r.text }));
	}

	private async handle(msg: AgentMessage): Promise<void> {
		const { topic, limit: requestedLimit } = (msg.payload ?? {}) as { topic?: string; limit?: number };
		const limit = typeof requestedLimit === 'number' && requestedLimit > 0 ? Math.floor(requestedLimit) : DEFAULT_RESULTS_PER_STORE;
		if (!topic || !msg.correlationId) return;
		const task = this.tasks.add(topic);
		this.bus.event(this.agentId, msg.from, { status: 'searching', topic }, `Searching: ${topic}`);

		try {
			// In-memory research cache (invalidated the moment a matched file changes) instead of persisted
			// agent memory: the old topicDocumentMap stored full document text on disk, bloated every
			// settings save, and kept serving stale text after a file was edited.
			const key = ResearchCache.key('reader_topic', { reader: this.agentId, topic: this.normalizedTopic(topic), limit });
			const { value: documents, hit: cached } = await this.plugin.researchCache.getOrFetch(key, async () => {
				const value = await this.search(topic, limit);
				return { value, sourceFiles: [...new Set(value.map((d) => d.path))] };
			});

			this.tasks.setStatus(task.id, 'done');
			this.bus.event(this.agentId, msg.from, { status: 'idle', topic, resultCount: documents.length, cached }, `Found ${documents.length} document(s)`);
			this.bus.respond(msg.correlationId, this.agentId, { documents }, { resultCount: documents.length, cached });
		} catch (e) {
			this.tasks.setStatus(task.id, 'failed', e instanceof Error ? e.message : String(e));
			this.bus.respond(msg.correlationId, this.agentId, { documents: [] });
		}
	}
}
