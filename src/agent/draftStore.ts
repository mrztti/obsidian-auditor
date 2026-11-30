import type { EvidenceForPrompt, RatingCode } from '../geminiGenerate';
import type { DraftStage } from './types';

export interface DraftQa {
	passed: boolean;
	/** Findings from the LAST QA pass (empty when it passed). */
	findings: string[];
	/** QA passes run on this draft, including repairs. */
	attempts: number;
	/** Whether the very first QA pass already passed — the "first-pass rate" metric. */
	firstPass: boolean;
}

/** One QA-checked conclusion for one (control, stage), held by the plugin rather than copied around by the agent. */
export interface StoredDraft {
	key: string;
	controlNumber: string;
	stage: DraftStage;
	conclusionText: string;
	rating: RatingCode;
	/** The evidence the writer and QA saw — kept so a later re-check judges against the same material. */
	evidence: EvidenceForPrompt[];
	citedEvidenceIds: string[];
	assumptions: string[];
	unresolvedIssues: string[];
	qa: DraftQa;
	/** Fingerprint of the writing context QA judged against — see `writingRulesHash`. */
	rulesHash: string;
	/** What the draft was based on: if the control text or this stage's saved conclusion/rating changes, the draft is stale. */
	baseline: { controlText: string; conclusion: string; rating: string };
	/** Lessons/feedback that were injected into the drafting and QA calls. */
	lessonsUsed: string[];
	createdAt: number;
}

/**
 * The session's drafts, keyed `control:stage`. `prepare_control_conclusion` writes here and
 * `propose_control_changes` reads from here by key, so the conclusion text and rating never travel
 * through the agent's own context (no copying, no truncation, no lost ratings). Shared by the chat
 * agent and every per-control worker of one chat session; cleared when the chat is reset.
 */
export class DraftStore {
	private drafts = new Map<string, StoredDraft>();

	static key(controlNumber: string, stage: DraftStage): string {
		return `${controlNumber}:${stage}`;
	}

	put(draft: StoredDraft): void {
		this.drafts.set(draft.key, draft);
	}

	get(controlNumber: string, stage: DraftStage): StoredDraft | undefined {
		return this.drafts.get(DraftStore.key(controlNumber, stage));
	}

	delete(controlNumber: string, stage: DraftStage): void {
		this.drafts.delete(DraftStore.key(controlNumber, stage));
	}

	clear(): void {
		this.drafts.clear();
	}
}
