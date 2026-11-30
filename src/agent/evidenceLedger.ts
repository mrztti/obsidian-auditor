import type { EvidenceForPrompt } from '../geminiGenerate';

/** Indexes whose content is CURRENT evidence for this audit — the only ones a conclusion may rest on. */
export const CURRENT_EVIDENCE_KINDS = new Set(['evidence', 'interviewEvidence']);

export interface LedgerInput {
	source: string;
	path: string;
	location: string;
	text: string;
}

/**
 * Every piece of document text one agent task has retrieved, under a short id (`ev12`). Search and
 * read tools register what they return here and show the model the ids; the drafting tool is then
 * given ids, and pulls the VERBATIM text for the writer and QA — so evidence reaches them as the
 * documents say it, not as the agent paraphrased it, and the agent never has to copy evidence into
 * a tool call. Per task: a fresh worker gets a fresh ledger.
 */
export class EvidenceLedger {
	private byId = new Map<string, EvidenceForPrompt>();
	private idByKey = new Map<string, string>();
	private counter = 0;
	/** Whether any search/read of a CURRENT-evidence index happened this task — required before drafting. */
	searchedCurrentEvidence = false;

	/** Registers an item and returns its id — the same passage retrieved twice keeps one id. */
	add(input: LedgerInput): string {
		const key = `${input.path}\u0000${input.location}\u0000${input.text.length}\u0000${input.text.slice(0, 120)}`;
		const existing = this.idByKey.get(key);
		if (existing) return existing;
		const id = `ev${++this.counter}`;
		this.byId.set(id, { id, source: input.source, path: input.path, location: input.location, text: input.text, fileName: input.path.split('/').pop() ?? input.path });
		this.idByKey.set(key, id);
		if (CURRENT_EVIDENCE_KINDS.has(input.source)) this.searchedCurrentEvidence = true;
		return id;
	}

	get(id: string): EvidenceForPrompt | undefined {
		return this.byId.get(id.trim());
	}

	/** Resolves ids in the order given, skipping duplicates; unknown ids are reported, not guessed. */
	resolve(ids: string[]): { found: EvidenceForPrompt[]; unknown: string[] } {
		const found: EvidenceForPrompt[] = [];
		const unknown: string[] = [];
		const seen = new Set<string>();
		for (const raw of ids) {
			const id = raw.trim().replace(/^\[|\]$/g, '');
			if (seen.has(id)) continue;
			seen.add(id);
			const item = this.byId.get(id);
			if (item) found.push(item);
			else unknown.push(raw);
		}
		return { found, unknown };
	}

	get size(): number {
		return this.byId.size;
	}
}
