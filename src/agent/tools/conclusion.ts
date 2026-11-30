import { Type } from '@google/genai';
import { buildWritingContext } from '../../writing/writingContext';
import { CURRENT_EVIDENCE_KINDS } from '../evidenceLedger';
import { lessonsForControl } from '../lessons';
import { isRatingCode, qaWithRepair, storeDraft, type PipelineEnv } from '../conclusionPipeline';
import type { DraftStage } from '../types';
import { str, type AgentTool } from './types';

const STAGE_LABEL: Record<DraftStage, string> = { stage1: 'Stage 1', stage2: 'Stage 2' };
const VALID_STAGES: DraftStage[] = ['stage1', 'stage2'];
/** Evidence may come from current evidence, interview notes, and (as requirement context only) the standards. */
const DRAFTABLE_SOURCES = new Set([...CURRENT_EVIDENCE_KINDS, 'standards']);

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []);

/**
 * Writes one control's Stage 1 and/or Stage 2 conclusion end to end, in ONE tool call:
 *  1. loads the control (text, audit guidance, existing conclusions) itself — the agent never copies them in;
 *  2. pulls the cited evidence VERBATIM from the evidence ledger by id;
 *  3. injects the reviewer feedback and lessons relevant to this control;
 *  4. drafts with the full writing context, then runs independent QA with bounded self-repair;
 *  5. stores the result in the session's draft store, where `propose_control_changes` picks it up by key.
 * The agent only gets a compact result back (rating, QA verdict, findings, gaps) — never the full
 * text to relay.
 */
export const prepareControlConclusionTool: AgentTool = {
	parallelSafe: true,
	declaration: {
		name: 'prepare_control_conclusion',
		description:
			'Write, QA-check and store a control\'s Stage 1 and/or Stage 2 conclusion. Give it the ids of the evidence you retrieved (from find_evidence / search_documents / read_document) — the tool reads the control and the evidence text itself; never paste documents or the control text. It drafts against the configured writing rules, runs an independent QA check (repairing what QA flags), and stores the result as a draft. It returns the rating, the QA verdict with any findings, and the evidence gaps. If QA still fails, either gather the missing evidence and call this again, or leave it — the reviewer sees the findings next to the draft.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				controlId: { type: Type.STRING, description: 'Exact control number.' },
				stages: { type: Type.ARRAY, items: { type: Type.STRING, enum: VALID_STAGES }, description: 'Which stage(s) to write — both in one call when both are requested.' },
				evidenceIds: { type: Type.ARRAY, items: { type: Type.STRING }, description: 'Ids (e.g. "ev3") of the retrieved evidence this conclusion should rest on. Empty only if nothing relevant exists — the conclusion will then state the gap.' },
				notes: { type: Type.STRING, description: 'Optional: your interpretation for the writer — how the pieces of evidence relate to the requirement, contradictions you noticed, what is missing. Not a substitute for evidence ids.' },
				requestedChanges: { type: Type.ARRAY, items: { type: Type.STRING }, description: 'Specific changes to make when revising (e.g. the reviewer\'s rejection comment, verbatim).' },
			},
			required: ['controlId', 'stages', 'evidenceIds'],
		},
	},
	label: (a) => `Writing ${Array.isArray(a.stages) ? (a.stages as string[]).map((s) => STAGE_LABEL[s as DraftStage] ?? s).join(' + ') : 'conclusion'} for ${str(a.controlId)}`,
	run: async (args, ctx) => {
		const controlId = str(args.controlId).trim();
		if (!controlId) return { ok: false, output: { error: 'controlId is required.' }, summary: 'Missing control id' };
		if (ctx.scopeControls && !ctx.scopeControls.includes(controlId)) {
			return { ok: false, output: { error: `This task only covers ${ctx.scopeControls.join(', ')}.` }, summary: `Blocked: ${controlId} is out of scope` };
		}
		const stages = strings(args.stages).filter((s): s is DraftStage => VALID_STAGES.includes(s as DraftStage));
		if (stages.length === 0) return { ok: false, output: { error: 'stages must include "stage1" and/or "stage2".' }, summary: 'No stage requested' };
		if (!ctx.ledger.searchedCurrentEvidence) {
			return { ok: false, output: { error: 'No current evidence has been retrieved in this task yet — call find_evidence (or search_documents) first.' }, summary: 'Blocked: no current evidence retrieved' };
		}

		const { found: evidence, unknown } = ctx.ledger.resolve(strings(args.evidenceIds));
		if (unknown.length > 0) {
			return { ok: false, output: { error: `Unknown evidence id(s): ${unknown.join(', ')}. Use only ids returned by find_evidence, search_documents or read_document in this task.` }, summary: 'Blocked: unknown evidence ids' };
		}
		const notCitable = evidence.filter((e) => !DRAFTABLE_SOURCES.has(e.source));
		if (notCitable.length > 0) {
			return { ok: false, output: { error: `${notCitable.map((e) => e.id).join(', ')} come from ${[...new Set(notCitable.map((e) => e.source))].join(', ')} — other controls' write-ups are never evidence. Remove them.` }, summary: 'Blocked: non-evidence sources cited' };
		}

		const { found } = await ctx.controls.load([controlId]);
		const record = found[0]?.record;
		if (!record) return { ok: false, output: { error: `Control ${controlId} not found.` }, summary: `Control ${controlId} not found` };
		const control = { number: record.number, text: record.control, guidance: record.auditGuidance };

		const lessons = await lessonsForControl(ctx.plugin, { number: control.number, text: control.text }, stages);
		const env: PipelineEnv = {
			plugin: ctx.plugin,
			model: ctx.isBurnActive() ? ctx.plugin.settings.boostedModel.trim() || undefined : undefined,
			recordUsage: (meta) => { ctx.recordUsage(meta); },
			callWithRecovery: (fn) => ctx.callWithRecovery(fn),
		};

		const drafted = await ctx.callWithRecovery(() => ctx.plugin.geminiGenerate.prepareControlConclusion({
			controlNumber: control.number,
			controlText: control.text,
			stages,
			writingContext: buildWritingContext(ctx.plugin, { stages, purpose: 'draft', guidance: control.guidance, lessons }),
			evidence,
			notes: str(args.notes),
			priorConclusions: { stage1: record.todConclusion, stage2: record.toeConclusion },
			requestedChanges: strings(args.requestedChanges),
			userInstructions: ctx.itemInstructions(control.number),
		}, env.model));
		ctx.recordUsage(drafted.usage);

		const byStage = new Map(drafted.stages.filter((s) => stages.includes(s.stage)).map((s) => [s.stage, s]));
		const missing = stages.filter((s) => !byStage.has(s));
		const qa = await qaWithRepair(env, control, lessons, [...byStage.values()].map((s) => ({
			stage: s.stage,
			conclusion: s.conclusionText,
			rating: isRatingCode(s.rating) ? s.rating : '-',
			evidence,
		})));

		const out = [...qa.values()].map((o) => {
			const draft = byStage.get(o.stage)!;
			const stored = storeDraft(ctx.plugin, ctx.drafts, control, o, {
				citedEvidenceIds: draft.citedEvidenceIds ?? [],
				assumptions: draft.assumptions ?? [],
				unresolvedIssues: draft.unresolvedIssues ?? [],
				baseline: {
					controlText: record.control,
					conclusion: o.stage === 'stage1' ? record.todConclusion : record.toeConclusion,
					rating: o.stage === 'stage1' ? record.todRating : record.toeRating,
				},
				lessonsUsed: lessons.map((l) => l.text),
			});
			return {
				draft: stored.key,
				stage: o.stage,
				rating: o.rating,
				qa: o.passed ? 'passed' : 'failed',
				qaChecks: o.attempts,
				...(o.passed ? {} : { qaFindings: o.findings }),
				unresolvedIssues: stored.unresolvedIssues,
				citedEvidence: stored.citedEvidenceIds,
			};
		});
		const failed = out.filter((o) => o.qa === 'failed');
		return {
			output: {
				controlId: control.number,
				stages: out,
				...(missing.length > 0 ? { notDrafted: missing, note: 'The writer returned nothing for these stages — call again for them.' } : {}),
				...(lessons.length > 0 ? { lessonsApplied: lessons.length } : {}),
				nextStep: failed.length === 0
					? 'Stored and QA-passed. Nothing to copy — it is proposed by its draft key.'
					: 'Stored, but QA could not confirm it. If a finding points to MISSING evidence, retrieve it and call this tool again for that stage; if it is about wording only, leave it — the reviewer will see the findings next to the draft.',
			},
			summary: `${control.number}: ${out.map((o) => `${STAGE_LABEL[o.stage]}=${o.rating} (QA ${o.qa}${o.qaChecks > 1 ? ` after ${o.qaChecks} checks` : ''})`).join(', ')}`,
		};
	},
};
