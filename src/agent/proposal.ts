import type AuditorPlugin from '../main';
import { CONTROL_RATINGS, CONTROL_STATUSES, todayIsoDate, type ControlRecord } from '../controlNote';
import { writingRulesHash } from '../writing/writingContext';
import { qaWithRepair, type PipelineEnv } from './conclusionPipeline';
import type { ControlStore } from './controlStore';
import { DraftStore, type StoredDraft } from './draftStore';
import { describeEdit, learnFromReview, lessonsForControl, type ReviewSignal } from './lessons';
import {
	FIELD_LABELS,
	STAGE_FOR_FIELD,
	type AgentHost,
	type ApplyOutcome,
	type DiffEntry,
	type DraftStage,
	type EditableControlField,
	type ResolvedChange,
	type ReviewItem,
} from './types';

const display = (v: string | boolean): string => (typeof v === 'boolean' ? (v ? 'yes' : 'no') : v);

const STAGE_LABEL: Record<DraftStage, string> = { stage1: 'Stage 1', stage2: 'Stage 2' };

const SELECT_OPTIONS: Partial<Record<EditableControlField, readonly string[]>> = {
	status: CONTROL_STATUSES,
	todRating: CONTROL_RATINGS,
	toeRating: CONTROL_RATINGS,
};

/** Builds one field's diff entry, with a hand-edit descriptor that writes straight into `change.after` — so a refinement the user types in the review card is exactly what `apply()` saves, no separate plumbing needed. */
function fieldEntry(change: ResolvedChange, field: EditableControlField): DiffEntry {
	const before = display(change.before[field]);
	const options = SELECT_OPTIONS[field];
	const label = FIELD_LABELS[field];
	if (typeof change.after[field] === 'boolean') {
		return {
			label,
			before,
			after: display(change.after[field]),
			edit: { kind: 'boolean', get: () => change.after[field] as boolean, set: (v) => { (change.after as unknown as Record<string, unknown>)[field] = v; } },
		};
	}
	if (options) {
		return {
			label,
			before,
			after: display(change.after[field]),
			edit: { kind: 'select', options: [...options], get: () => change.after[field] as string, set: (v) => { (change.after as unknown as Record<string, unknown>)[field] = v; } },
		};
	}
	return {
		label,
		before,
		after: display(change.after[field]),
		edit: { kind: 'text', get: () => change.after[field] as string, set: (v) => { (change.after as unknown as Record<string, unknown>)[field] = v; } },
	};
}

/** The comments entry is special: only the newly-appended comments (one per line) are editable, each still auto-dated on save — the already-existing history above them is untouched either way. */
function commentsEntry(change: ResolvedChange): DiffEntry {
	const priorCount = change.before.comments.length;
	return {
		label: FIELD_LABELS.comments,
		before: '',
		after: change.after.comments.slice(priorCount).map((c) => `${c.date}: ${c.text}`).join('\n'),
		edit: {
			kind: 'text',
			get: () => change.after.comments.slice(priorCount).map((c) => c.text).join('\n'),
			set: (v) => {
				const lines = v.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
				change.after.comments = [...change.before.comments, ...lines.map((text) => ({ date: todayIsoDate(), text }))];
			},
		},
	};
}

/** Which `DraftStage` (if any) a changed field belongs to — fields outside `STAGE_FOR_FIELD` (and `comments`) are "general". */
const stageOf = (field: EditableControlField | 'comments'): DraftStage | 'general' => (field === 'comments' ? 'general' : STAGE_FOR_FIELD[field] ?? 'general');

/** One independently reviewable slice of a `ResolvedChange` — either its general (non-stage) fields, or one stage's fields — so Stage 1 and Stage 2 (and any plain field edits) can be accepted or rejected separately per FR-2.1/FR-3.4, even when they were drafted and proposed together. */
export interface ControlSubItem {
	key: string;
	controlNumber: string;
	stage: DraftStage | 'general';
	fields: (EditableControlField | 'comments')[];
	reviewItem: ReviewItem;
}

/**
 * Splits one control's resolved change into up to three sub-items (general / Stage 1 / Stage 2),
 * each its own reviewable card. A control touched on only one "lane" (the common case — e.g. a
 * single-field edit) gets exactly one sub-item, keyed by the plain control number so its behavior
 * and the diff/outcome keying are unchanged from before this split existed.
 */
export function splitIntoSubItems(change: ResolvedChange, plugin: AuditorPlugin): ControlSubItem[] {
	const lanes: (DraftStage | 'general')[] = ['general', 'stage1', 'stage2'];
	const groups = lanes
		.map((lane) => ({ lane, fields: change.changedFields.filter((f) => stageOf(f) === lane) }))
		.filter((g) => g.fields.length > 0);
	const multi = groups.length > 1;

	return groups.map(({ lane, fields }) => {
		const key = multi ? `${change.number}::${lane}` : change.number;
		const title = lane === 'general' ? change.number : `${change.number} · ${STAGE_LABEL[lane]}`;
		return {
			key,
			controlNumber: change.number,
			stage: lane,
			fields,
			reviewItem: {
				key,
				title,
				subtitle: change.after.topic || change.after.control.slice(0, 60),
				open: { label: 'Open note', run: () => { void plugin.app.workspace.getLeaf('tab').openFile(change.file); } },
				entries: fields.map((field) => (field === 'comments' ? commentsEntry(change) : fieldEntry(change, field))),
			},
		};
	});
}

/**
 * Rebuilds one `ResolvedChange` per control number from only the sub-items that were actually
 * accepted — so a control where Stage 1 was accepted and Stage 2 rejected gets exactly its Stage 1
 * fields written, never a wholesale overwrite with the rejected Stage 2 draft along for the ride.
 */
function buildAcceptedChanges(resolved: ResolvedChange[], subItems: ControlSubItem[], approvedKeys: string[]): ResolvedChange[] {
	const approved = new Set(approvedKeys);
	const out: ResolvedChange[] = [];
	for (const change of resolved) {
		const acceptedFields = new Set(
			subItems.filter((s) => s.controlNumber === change.number && approved.has(s.key)).flatMap((s) => s.fields),
		);
		if (acceptedFields.size === 0) continue;
		const after = { ...change.before, comments: [...change.before.comments] };
		for (const field of acceptedFields) {
			if (field === 'comments') after.comments = [...change.after.comments];
			else (after as unknown as Record<string, unknown>)[field] = (change.after as unknown as Record<string, unknown>)[field];
		}
		out.push({ ...change, after, changedFields: [...acceptedFields] });
	}
	return out;
}

/** Outcomes come back keyed by control number (one write per control); the UI needs them keyed by sub-item so each independently-reviewed card (general/Stage 1/Stage 2) shows its own Saved/Failed/Not applied status. A sub-item that was never approved simply gets no entry, same as before this split existed. */
function reKeyOutcomesBySubItem(outcomes: ApplyOutcome[], subItems: ControlSubItem[], approvedKeys: string[]): ApplyOutcome[] {
	const byNumber = new Map(outcomes.map((o) => [o.key, o]));
	const approved = new Set(approvedKeys);
	return subItems
		.filter((s) => approved.has(s.key))
		.map((s): ApplyOutcome | null => {
			const outcome = byNumber.get(s.controlNumber);
			return outcome ? { ...outcome, key: s.key } : null;
		})
		.filter((o): o is ApplyOutcome => o !== null);
}

/** Everything `proposeChanges` needs from whoever runs it — a tool context, or the drafting runner. */
export interface ProposalEnv extends PipelineEnv {
	controls: ControlStore;
	drafts: DraftStore;
	host: AgentHost;
	/** Only these controls may be proposed (the Reviewer's per-control task) — null for no restriction. */
	scopeControls: string[] | null;
	burn: boolean;
}

export interface ProposeRequest {
	summary: string;
	/** Stored drafts to propose, by control and stage. */
	drafts: { controlNumber: string; stages: DraftStage[] }[];
	/** The model's raw `changes` for NON-conclusion fields (status, session, …) — conclusions and ratings only ever come from drafts. */
	fieldChanges: unknown[];
}

export interface ProposeResult {
	/** Set when nothing was shown to the user — the reason, for the agent to act on. */
	error?: string;
	saved: { controlNumber: string; stage: DraftStage | 'general' }[];
	rejected: { controlNumber: string; stage: DraftStage | 'general'; comment: string }[];
	failed: ApplyOutcome[];
	/** Drafts whose control changed since they were written — must be redrafted. */
	stale: string[];
	missing: string[];
	/** True when the review was cancelled (stopped) before a decision. */
	undecided: boolean;
}

const STAGE_FIELDS: Record<DraftStage, { conclusion: 'todConclusion' | 'toeConclusion'; rating: 'todRating' | 'toeRating' }> = {
	stage1: { conclusion: 'todConclusion', rating: 'todRating' },
	stage2: { conclusion: 'toeConclusion', rating: 'toeRating' },
};

const CONCLUSION_FIELDS = new Set(['todConclusion', 'toeConclusion', 'todRating', 'toeRating']);

/** A draft is stale once the control text, or that stage's saved conclusion/rating, no longer matches what it was written from. */
function isStale(draft: StoredDraft, record: ControlRecord): boolean {
	const f = STAGE_FIELDS[draft.stage];
	return record.control !== draft.baseline.controlText || record[f.conclusion] !== draft.baseline.conclusion || record[f.rating] !== draft.baseline.rating;
}

/** Notices shown on a stage's review card: QA could not confirm it, the evidence gaps, and which lessons were applied. */
function draftNotices(draft: StoredDraft): ReviewItem['notices'] {
	const notices: NonNullable<ReviewItem['notices']> = [];
	if (!draft.qa.passed) notices.push({ tone: 'warning', title: `QA failed after ${draft.qa.attempts} check${draft.qa.attempts === 1 ? '' : 's'} — the text below includes QA's attempted fixes`, lines: draft.qa.findings });
	if (draft.unresolvedIssues.length > 0) notices.push({ tone: 'info', title: 'Evidence gaps', lines: draft.unresolvedIssues });
	if (draft.lessonsUsed.length > 0) notices.push({ tone: 'info', title: `${draft.lessonsUsed.length} lesson${draft.lessonsUsed.length === 1 ? '' : 's'} from past reviews applied`, lines: draft.lessonsUsed });
	return notices;
}

/**
 * The one path every proposal takes — the chat agent's `propose_control_changes`, the drafting
 * runner and the Reviewer all call this. Conclusions and ratings come ONLY from stored drafts (by
 * key, never re-typed by a model); other fields may come from `fieldChanges`. A draft QA'd under
 * since-changed writing rules is re-checked first; a stale draft is refused. Drafts that failed QA
 * are still proposed, flagged with QA's findings, for the reviewer to fix or reject. After the
 * review, every rejection reason, approval note and hand edit is learned from in the background.
 */
export async function proposeChanges(env: ProposalEnv, req: ProposeRequest): Promise<ProposeResult> {
	const result: ProposeResult = { saved: [], rejected: [], failed: [], stale: [], missing: [], undecided: false };

	// 1. Collect the requested drafts.
	const wanted: StoredDraft[] = [];
	for (const ref of req.drafts) {
		for (const stage of ref.stages) {
			const d = env.drafts.get(ref.controlNumber, stage);
			if (d) wanted.push(d);
			else result.missing.push(DraftStore.key(ref.controlNumber, stage));
		}
	}

	// 2. Re-read those controls and drop stale drafts.
	const draftNumbers = [...new Set(wanted.map((d) => d.controlNumber))];
	const { found } = draftNumbers.length > 0 ? await env.controls.load(draftNumbers) : { found: [] };
	const records = new Map(found.map((e) => [e.record.number, e.record]));
	const fresh: StoredDraft[] = [];
	for (const d of wanted) {
		const record = records.get(d.controlNumber);
		if (!record || isStale(d, record)) result.stale.push(d.key);
		else fresh.push(d);
	}

	// 3. Drafts QA'd under different writing rules are QA'd again, against the current ones.
	const currentHash = writingRulesHash(env.plugin);
	const byControl = new Map<string, StoredDraft[]>();
	for (const d of fresh.filter((x) => x.rulesHash !== currentHash)) byControl.set(d.controlNumber, [...(byControl.get(d.controlNumber) ?? []), d]);
	for (const [number, list] of byControl) {
		const record = records.get(number)!;
		const control = { number, text: record.control, guidance: record.auditGuidance };
		const lessons = await lessonsForControl(env.plugin, control, list.map((d) => d.stage));
		const outcomes = await qaWithRepair(env, control, lessons, list.map((d) => ({ stage: d.stage, conclusion: d.conclusionText, rating: d.rating, evidence: d.evidence })));
		for (const d of list) {
			const o = outcomes.get(d.stage);
			if (!o) continue;
			d.conclusionText = o.conclusion;
			d.rating = o.rating;
			d.qa = { passed: o.passed, findings: o.findings, attempts: d.qa.attempts + o.attempts, firstPass: d.qa.firstPass };
			d.rulesHash = currentHash;
			env.drafts.put(d);
		}
	}

	// 4. Merge drafts and plain field edits into one change per control.
	const rawFieldChanges = (Array.isArray(req.fieldChanges) ? req.fieldChanges : []) as Record<string, unknown>[];
	const touchesConclusion = rawFieldChanges.some((c) => Object.keys(c?.fields ?? {}).some((k) => CONCLUSION_FIELDS.has(k)));
	if (touchesConclusion) {
		return { ...result, error: 'Conclusions and ratings can only be proposed from drafts (the `drafts` parameter) — write them with prepare_control_conclusion or draft_controls first. Use `changes` only for other fields.' };
	}
	const merged = new Map<string, { number: string; fields: Record<string, unknown> }>();
	for (const c of rawFieldChanges) {
		const number = typeof c?.number === 'string' ? c.number : '';
		const fields = { ...((c?.fields ?? {}) as Record<string, unknown>) };
		delete fields.comments; // the agent never writes control comments — those belong to the user
		merged.set(number, { number, fields: { ...(merged.get(number)?.fields ?? {}), ...fields } });
	}
	for (const d of fresh) {
		const f = STAGE_FIELDS[d.stage];
		const entry = merged.get(d.controlNumber) ?? { number: d.controlNumber, fields: {} };
		entry.fields[f.conclusion] = d.conclusionText;
		entry.fields[f.rating] = d.rating;
		merged.set(d.controlNumber, entry);
	}
	if (merged.size === 0) {
		return { ...result, error: result.stale.length > 0 || result.missing.length > 0 ? 'None of the requested drafts can be proposed (see stale/missing).' : 'Nothing to propose.' };
	}

	const parsed = env.controls.parseChanges([...merged.values()]);
	if ('error' in parsed) return { ...result, error: parsed.error };
	const resolved = env.controls.resolve(parsed.changes);
	if (resolved.length === 0) return { ...result, error: 'None of the proposed values differ from what is already saved — nothing to propose.' };
	if (env.scopeControls) {
		const outOfScope = resolved.filter((c) => !env.scopeControls!.includes(c.number)).map((c) => c.number);
		if (outOfScope.length > 0) return { ...result, error: `Only ${env.scopeControls.join(', ')} may be proposed in this task — not ${outOfScope.join(', ')}.` };
	}

	// 5. Review.
	const draftByKey = new Map(fresh.map((d) => [d.key, d]));
	const subItems = resolved.flatMap((c) => splitIntoSubItems(c, env.plugin));
	for (const s of subItems) {
		if (s.stage === 'general') continue;
		const d = draftByKey.get(DraftStore.key(s.controlNumber, s.stage));
		if (d) s.reviewItem.notices = draftNotices(d);
	}
	const resolvedByNumber = new Map(resolved.map((c) => [c.number, c]));
	const proposedValues = new Map(subItems.filter((s) => s.stage !== 'general').map((s) => {
		const f = STAGE_FIELDS[s.stage as DraftStage];
		const after = resolvedByNumber.get(s.controlNumber)!.after;
		return [s.key, { conclusion: after[f.conclusion], rating: after[f.rating] }];
	}));
	const qaFailedCount = fresh.filter((d) => !d.qa.passed).length;
	const decision = await env.host.requestApproval({
		heading: `Review proposed changes (${subItems.length} item${subItems.length === 1 ? '' : 's'} across ${resolved.length} control${resolved.length === 1 ? '' : 's'})${qaFailedCount > 0 ? ` — ${qaFailedCount} flagged by QA` : ''}`,
		summary: req.summary,
		items: subItems.map((s) => s.reviewItem),
		burn: env.burn,
	});
	if (decision.approved.length === 0 && decision.rejected.length === 0) {
		env.host.reportApplied([]);
		return { ...result, undecided: true };
	}

	// 6. Apply what was accepted (including any hand edits made in the card).
	const toApply = buildAcceptedChanges(resolved, subItems, decision.approved);
	const outcomes = toApply.length > 0 ? await env.controls.apply(toApply) : [];
	env.host.reportApplied(reKeyOutcomesBySubItem(outcomes, subItems, decision.approved));
	const savedNumbers = new Set(outcomes.filter((o) => o.ok).map((o) => o.key));
	result.failed = outcomes.filter((o) => !o.ok);

	// 7. Outcomes, memory and learning.
	const signals: ReviewSignal[] = [];
	for (const s of subItems) {
		const comment = decision.comments[s.key] ?? '';
		const change = resolvedByNumber.get(s.controlNumber)!;
		if (decision.rejected.includes(s.key)) {
			result.rejected.push({ controlNumber: s.controlNumber, stage: s.stage, comment });
			if (comment && s.stage !== 'general') signals.push({ kind: 'rejection', controlNumber: s.controlNumber, stage: s.stage, controlText: change.before.control, text: comment });
			continue;
		}
		if (!decision.approved.includes(s.key) || !savedNumbers.has(s.controlNumber)) continue;
		result.saved.push({ controlNumber: s.controlNumber, stage: s.stage });
		if (s.stage === 'general') continue;
		const stage = s.stage;
		const f = STAGE_FIELDS[stage];
		env.drafts.delete(s.controlNumber, stage);
		if (comment) signals.push({ kind: 'approval-note', controlNumber: s.controlNumber, stage, controlText: change.before.control, text: comment });
		const proposed = proposedValues.get(s.key);
		const savedValues = { conclusion: change.after[f.conclusion], rating: change.after[f.rating] as string };
		if (proposed && (proposed.conclusion !== savedValues.conclusion || proposed.rating !== savedValues.rating)) {
			signals.push({ kind: 'edit', controlNumber: s.controlNumber, stage, controlText: change.before.control, text: describeEdit(proposed, savedValues) });
		}
		await rememberAcceptedConclusion(env.plugin, s.controlNumber, stage, savedValues.rating);
	}
	if (signals.length > 0) void learnFromReview(env.plugin, signals);
	return result;
}

/** One live "accepted conclusion" fact per control and stage — the previous one is superseded, never left contradicting the new one. */
async function rememberAcceptedConclusion(plugin: AuditorPlugin, controlNumber: string, stage: DraftStage, rating: string): Promise<void> {
	const prior = plugin.agentMemory.query({ category: 'acceptedConclusion' }).find((m) => m.controlNumber === controlNumber && m.stage === stage);
	await plugin.agentMemory.remember(
		'acceptedConclusion',
		`${controlNumber} ${STAGE_LABEL[stage]}: rated ${rating || '(unrated)'} — user-approved conclusion saved to the control note (${todayIsoDate()}).`,
		controlNumber,
		{ supersedes: prior?.id, extra: { controlNumber, stage } },
	);
}
