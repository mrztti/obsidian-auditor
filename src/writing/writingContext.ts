import type AuditorPlugin from '../main';
import type { DraftStage } from '../agent/types';

/**
 * The ONE place the writing context every conclusion-related model call receives is assembled:
 * the configured writing rules, prohibited wording, rating definitions, a precedence statement,
 * and (per control) audit guidance and learned lessons.
 *
 * The writing rules are a user parameter that changes often, so nothing here — or anywhere that
 * calls this — inspects, parses or paraphrases them: they are passed through verbatim as opaque
 * text. Code only decides WHICH rules a call gets (the stages involved) and WHAT the call is for.
 *
 * Static parts come first (rules → prohibited wording → rating definitions → precedence), dynamic
 * parts last (guidance, lessons), so calls for different controls share the longest possible
 * prompt prefix and Gemini's implicit prompt cache can reuse it.
 */

export type WritingPurpose =
	/** Writing a conclusion. */
	| 'draft'
	/** Independently checking a conclusion. */
	| 'qa'
	/** Gathering or selecting evidence a conclusion will be written from — not writing it. */
	| 'retrieve'
	/** Turning a reviewer's feedback into a reusable lesson. */
	| 'distill'
	/** The per-control agent's system prompt: researching and orchestrating one control's write-up. */
	| 'worker';

const STAGE_TITLE: Record<DraftStage, string> = {
	stage1: 'Stage 1 (Test of Design)',
	stage2: 'Stage 2 (Test of Effectiveness)',
};

const PURPOSE_LINE: Record<WritingPurpose, string> = {
	draft: 'Write the conclusion so it complies with the writing rules below. They are the authority on structure, phrasing, citation format and which sources may be cited.',
	qa: 'Judge the conclusion strictly against the writing rules below. They are the authority on structure, phrasing, citation format and which sources may be cited. Do not enforce any convention that is not in them or in the other instructions given here.',
	retrieve: 'The eventual write-up must follow the writing rules below. You are NOT writing it — use the rules only to understand what information it will need (what it must state, cite or describe), so that the right material is gathered.',
	distill: 'These are the CURRENT writing rules. A lesson must never contradict them; if feedback conflicts with them, the rules win.',
	worker: 'Your control\'s conclusion will be written and QA-checked against the writing rules below. Use them to know what evidence and details the write-up will need, and gather exactly that.',
};

const PRECEDENCE = 'When instructions conflict, follow this order: the user\'s own instructions for this specific item, then the control\'s audit guidance, then the writing rules, then lessons learned from past reviews, then the style of past reference reports.';

/** A lesson or piece of feedback selected for one control — see `src/agent/lessons.ts`. */
export interface InjectedLesson {
	kind: 'lesson' | 'controlFeedback';
	text: string;
	/** Learned under a different version of the writing context than the current one. */
	stale: boolean;
}

export interface WritingContextOptions {
	stages: DraftStage[];
	purpose: WritingPurpose;
	/** Per-draft rules from the manual pipeline's editable "Writing rules" step, used instead of the settings for those stages. */
	rulesOverride?: Partial<Record<DraftStage, string>>;
	/** The control's audit guidance. Omit for calls covering several controls — give it per item there instead. */
	guidance?: string;
	lessons?: InjectedLesson[];
}

function stageRules(plugin: AuditorPlugin, stage: DraftStage, override?: Partial<Record<DraftStage, string>>): string {
	const fromOverride = override?.[stage];
	if (fromOverride !== undefined) return fromOverride.trim();
	return (stage === 'stage1' ? plugin.settings.defaultWritingRules : plugin.settings.defaultStage2WritingRules).trim();
}

function ratingDefinitionsBlock(plugin: AuditorPlugin): string {
	const defs = plugin.settings.ratingDefinitions;
	return [
		'Rating codes (use exactly one of these codes; what each means in this engagement):',
		...(['C', 'C*', 'NC', '-'] as const).map((code) => `- "${code}": ${defs[code]}`),
	].join('\n');
}

function prohibitedBlock(plugin: AuditorPlugin): string {
	const words = plugin.settings.writingStyleProfile?.prohibitedWording ?? [];
	return words.length > 0
		? `Prohibited wording (never use any of these, case-insensitive):\n${words.map((w) => `- ${w}`).join('\n')}`
		: 'Prohibited wording: (none configured)';
}

/** Renders lessons and control feedback as their own blocks. Exported for calls that need them per item (e.g. a batch QA call covering several controls). */
export function lessonsBlock(lessons: InjectedLesson[] | undefined): string {
	if (!lessons || lessons.length === 0) return '';
	const line = (l: InjectedLesson) => `- ${l.stale ? '(learned under earlier writing rules — apply only if still consistent with the current rules) ' : ''}${l.text}`;
	const feedback = lessons.filter((l) => l.kind === 'controlFeedback');
	const general = lessons.filter((l) => l.kind === 'lesson');
	return [
		...(feedback.length > 0 ? ['Reviewer feedback given earlier on THIS control (address it):', ...feedback.map(line), ''] : []),
		...(general.length > 0 ? ['Lessons learned from past reviews (apply them unless they conflict with the writing rules):', ...general.map(line)] : []),
	].join('\n').trim();
}

/** The full writing-context block for one call — see the file comment. */
export function buildWritingContext(plugin: AuditorPlugin, opts: WritingContextOptions): string {
	const stages: DraftStage[] = (['stage1', 'stage2'] as const).filter((s) => opts.stages.includes(s));
	const rules = stages.map((s) => `=== ${STAGE_TITLE[s]} writing rules ===\n${stageRules(plugin, s, opts.rulesOverride) || '(none configured)'}`);
	const guidance = opts.guidance?.trim();
	const lessons = lessonsBlock(opts.lessons);
	return [
		...rules,
		'',
		prohibitedBlock(plugin),
		'',
		ratingDefinitionsBlock(plugin),
		'',
		PRECEDENCE,
		PURPOSE_LINE[opts.purpose],
		...(guidance ? ['', 'Audit guidance for this control (house instructions for assessing and writing up THIS control):', guidance] : []),
		...(lessons ? ['', lessons] : []),
	].join('\n');
}

/** FNV-1a — a fast, synchronous fingerprint; only used to notice that the writing context changed, never for security. */
function fnv1a(text: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * Fingerprint of everything a QA verdict depends on besides the draft itself: both stages' rules,
 * prohibited wording and rating definitions. A draft QA'd (or a lesson learned) under a different
 * fingerprint was judged against rules the user has since changed.
 */
export function writingRulesHash(plugin: AuditorPlugin): string {
	const s = plugin.settings;
	return fnv1a([
		s.defaultWritingRules,
		s.defaultStage2WritingRules,
		(s.writingStyleProfile?.prohibitedWording ?? []).join('\n'),
		JSON.stringify(s.ratingDefinitions),
	].join('\u0000'));
}
