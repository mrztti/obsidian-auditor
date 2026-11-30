import type AuditorPlugin from '../main';
import { todayIsoDate } from '../controlNote';
import type { AgentMemoryItem } from '../settings';
import { buildWritingContext, writingRulesHash, type InjectedLesson } from '../writing/writingContext';
import type { DraftStage } from './types';

const STAGE_TITLE: Record<DraftStage, string> = { stage1: 'Stage 1 (Test of Design)', stage2: 'Stage 2 (Test of Effectiveness)' };

const appliesToStages = (item: AgentMemoryItem, stages: DraftStage[]): boolean =>
	!item.stage || item.stage === 'both' || stages.includes(item.stage);

/**
 * What gets injected into one control's drafting and QA calls — automatically, without the agent
 * having to remember to look:
 *  - every piece of reviewer feedback ever given on THIS control (exact match, oldest first);
 *  - every active lesson that applies to all conclusions, most often seen first;
 *  - topic-specific lessons whose similarity to this control clears the relevance threshold.
 * General lessons share the configured token budget, so the most valuable ones always fit.
 */
export async function lessonsForControl(plugin: AuditorPlugin, control: { number: string; text: string }, stages: DraftStage[]): Promise<InjectedLesson[]> {
	const store = plugin.agentMemory;
	const hash = writingRulesHash(plugin);
	const feedback: InjectedLesson[] = store
		.query({ category: 'controlFeedback' })
		.filter((m) => m.controlNumber === control.number && appliesToStages(m, stages))
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
		.map((m) => ({ kind: 'controlFeedback', text: m.content, stale: false }));

	const pool = store.query({ category: 'writingLesson' }).filter((m) => m.active !== false && appliesToStages(m, stages));
	const general: InjectedLesson[] = [];
	if (pool.length > 0) {
		let budgetChars = Math.max(0, plugin.settings.lessonBudgetTokens) * 4;
		const take = (m: AgentMemoryItem): void => {
			const cost = m.content.length + 16;
			if (cost > budgetChars) return;
			budgetChars -= cost;
			general.push({ kind: 'lesson', text: m.content, stale: !!m.rulesHash && m.rulesHash !== hash });
		};
		const universal = pool.filter((m) => m.lessonScope !== 'similar').sort((a, b) => (b.seen ?? 1) - (a.seen ?? 1));
		for (const m of universal) take(m);

		const topical = pool.filter((m) => m.lessonScope === 'similar');
		if (topical.length > 0) {
			const ranked = await store.search(`${stages.map((s) => STAGE_TITLE[s]).join(' and ')} conclusion for this control: ${control.text}`, { category: 'writingLesson' });
			const min = plugin.settings.lessonMinRelevance / 100;
			const topicalIds = new Set(topical.map((m) => m.id));
			for (const { item, score } of ranked) {
				if (!topicalIds.has(item.id)) continue;
				if (score < min) break;
				take(item);
			}
		}
	}
	return [...feedback, ...general];
}

/** One thing the reviewer told us, in the review card. */
export interface ReviewSignal {
	kind: 'rejection' | 'approval-note' | 'edit';
	controlNumber: string;
	stage: DraftStage;
	controlText: string;
	/** The comment, or (for an edit) a description of the drafted vs saved text — see `describeEdit`. */
	text: string;
}

/** Describes a hand edit made in the review card, for lesson extraction. */
export function describeEdit(drafted: { conclusion: string; rating: string }, saved: { conclusion: string; rating: string }): string {
	return [
		'The reviewer edited the drafted conclusion before accepting it.',
		...(drafted.rating !== saved.rating ? [`Rating changed from "${drafted.rating}" to "${saved.rating}".`] : []),
		...(drafted.conclusion !== saved.conclusion ? ['', 'As drafted:', drafted.conclusion, '', 'As saved by the reviewer:', saved.conclusion] : []),
	].join('\n');
}

/**
 * Learns from one review, in the background (never blocks the agent): every rejection reason or
 * approval note is stored as feedback on that control, and every signal — including hand edits —
 * is distilled against the CURRENT writing rules into a general lesson, a duplicate of an existing
 * one (which then counts as seen again), or nothing. Feedback that contradicts the rules is
 * dropped: the rules are the user's parameter and always win.
 */
export async function learnFromReview(plugin: AuditorPlugin, signals: ReviewSignal[]): Promise<void> {
	const store = plugin.agentMemory;
	for (const signal of signals) {
		try {
			if (signal.kind !== 'edit') {
				await store.remember(
					'controlFeedback',
					`${todayIsoDate()} — ${signal.kind === 'rejection' ? 'rejected' : 'note on approval'}: ${signal.text}`,
					signal.controlNumber,
					{ extra: { controlNumber: signal.controlNumber, stage: signal.stage, source: signal.kind } },
				);
			}
			const existing = store.query({ category: 'writingLesson' }).filter((m) => appliesToStages(m, [signal.stage]));
			const verdict = await plugin.geminiGenerate.distillReviewerSignal({
				signal: signal.text,
				controlNumber: signal.controlNumber,
				controlText: signal.controlText,
				stage: signal.stage,
				writingContext: buildWritingContext(plugin, { stages: [signal.stage], purpose: 'distill' }),
				existingLessons: existing.map((m) => ({ id: m.id, text: m.content })),
			});
			if (verdict.kind === 'general' && verdict.lesson.trim()) {
				await store.remember('writingLesson', verdict.lesson.trim(), `Review of ${signal.controlNumber} (${STAGE_TITLE[signal.stage]})`, {
					extra: {
						stage: verdict.bothStages ? 'both' : signal.stage,
						rulesHash: writingRulesHash(plugin),
						seen: 1,
						active: true,
						source: signal.kind,
						lessonScope: verdict.appliesTo === 'similar_controls' ? 'similar' : 'all',
					},
				});
			} else if (verdict.kind === 'duplicate') {
				const dup = existing.find((m) => m.id === verdict.duplicateOfId);
				if (dup) {
					dup.seen = (dup.seen ?? 1) + 1;
					plugin.scheduleMemorySave();
				}
			}
		} catch (e) {
			console.warn('[Auditor] could not learn from review feedback', e);
		}
	}
}
