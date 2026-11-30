import type AuditorPlugin from '../main';
import type { EvidenceForPrompt, RatingCode } from '../geminiGenerate';
import { buildWritingContext, writingRulesHash, type InjectedLesson } from '../writing/writingContext';
import { DraftStore, type StoredDraft } from './draftStore';
import type { DraftStage } from './types';

const RATING_CODES: RatingCode[] = ['C', 'C*', 'NC', '-'];
export const isRatingCode = (v: unknown): v is RatingCode => typeof v === 'string' && (RATING_CODES as string[]).includes(v);

/** The model-call plumbing a pipeline step needs from whoever runs it (a tool's context). */
export interface PipelineEnv {
	plugin: AuditorPlugin;
	/** Boosted model under Burn Mode, otherwise undefined (the regular model). */
	model: string | undefined;
	recordUsage(meta: { promptTokenCount?: number; cachedContentTokenCount?: number; candidatesTokenCount?: number } | undefined): void;
	callWithRecovery<T>(fn: () => Promise<T>): Promise<T>;
}

export interface ControlForPipeline {
	number: string;
	text: string;
	guidance: string;
}

export interface StageDraft {
	stage: DraftStage;
	conclusion: string;
	rating: RatingCode;
	evidence: EvidenceForPrompt[];
}

export interface QaOutcome extends StageDraft {
	passed: boolean;
	findings: string[];
	attempts: number;
	firstPass: boolean;
}

/**
 * Independent QA with bounded self-repair, for one control's stage(s) at once. QA receives exactly
 * what the writer had — control text, audit guidance, injected lessons/feedback, the verbatim
 * evidence, and the full writing context — and returns a corrected text. A failed stage's corrected
 * text is QA'd again, up to `qaRepairAttempts` times (and only while QA actually changes something),
 * instead of the agent redrafting from scratch. A stage that still fails keeps QA's last corrected
 * text together with the findings, so the reviewer sees exactly what QA could not confirm.
 */
export async function qaWithRepair(env: PipelineEnv, control: ControlForPipeline, lessons: InjectedLesson[], drafts: StageDraft[]): Promise<Map<DraftStage, QaOutcome>> {
	const writingContext = buildWritingContext(env.plugin, { stages: drafts.map((d) => d.stage), purpose: 'qa', guidance: control.guidance, lessons });
	const maxAttempts = 1 + Math.max(0, env.plugin.settings.qaRepairAttempts);
	const outcomes = new Map<DraftStage, QaOutcome>();
	let pending: QaOutcome[] = drafts.map((d) => ({ ...d, passed: false, findings: [], attempts: 0, firstPass: false }));

	while (pending.length > 0) {
		const batch = pending;
		const call = await env.callWithRecovery(() => env.plugin.geminiGenerate.qaReviewConclusionsBatch(
			batch.map((p) => ({ controlId: control.number, stage: p.stage, controlText: control.text, conclusionText: p.conclusion, rating: p.rating, evidenceReferences: [], evidence: p.evidence })),
			writingContext,
			env.model,
		));
		env.recordUsage(call.usage);
		const next: QaOutcome[] = [];
		batch.forEach((p, i) => {
			const r = call.results.find((x) => x.stage === p.stage) ?? call.results[i];
			p.attempts++;
			if (!r) {
				p.findings = ['QA returned no result for this stage.'];
				outcomes.set(p.stage, p);
				return;
			}
			if (p.attempts === 1) p.firstPass = r.pass;
			const corrected = r.correctedConclusionText?.trim() ? r.correctedConclusionText : p.conclusion;
			const correctedRating = isRatingCode(r.correctedRating) ? r.correctedRating : p.rating;
			const changed = corrected !== p.conclusion || correctedRating !== p.rating;
			p.conclusion = corrected;
			p.rating = correctedRating;
			if (r.pass) {
				p.passed = true;
				p.findings = [];
				outcomes.set(p.stage, p);
				return;
			}
			p.findings = r.findings.length > 0 ? r.findings : ['QA failed this draft without naming a specific finding.'];
			if (p.attempts < maxAttempts && changed) next.push(p);
			else outcomes.set(p.stage, p);
		});
		pending = next;
	}
	return outcomes;
}

/** Stores one stage's QA outcome as the session's draft for that (control, stage). */
export function storeDraft(
	plugin: AuditorPlugin,
	drafts: DraftStore,
	control: ControlForPipeline,
	outcome: QaOutcome,
	extra: { citedEvidenceIds: string[]; assumptions: string[]; unresolvedIssues: string[]; baseline: StoredDraft['baseline']; lessonsUsed: string[] },
): StoredDraft {
	const draft: StoredDraft = {
		key: DraftStore.key(control.number, outcome.stage),
		controlNumber: control.number,
		stage: outcome.stage,
		conclusionText: outcome.conclusion,
		rating: outcome.rating,
		evidence: outcome.evidence,
		citedEvidenceIds: extra.citedEvidenceIds,
		assumptions: extra.assumptions,
		unresolvedIssues: extra.unresolvedIssues,
		qa: { passed: outcome.passed, findings: outcome.findings, attempts: outcome.attempts, firstPass: outcome.firstPass },
		rulesHash: writingRulesHash(plugin),
		baseline: extra.baseline,
		lessonsUsed: extra.lessonsUsed,
		createdAt: Date.now(),
	};
	drafts.put(draft);
	return draft;
}
