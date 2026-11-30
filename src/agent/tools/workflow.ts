import { Type } from '@google/genai';
import type { DraftStage } from '../types';
import { str, type AgentTool } from './types';

const VALID_STAGES: DraftStage[] = ['stage1', 'stage2'];

/** Ends a per-control worker's task. Whatever was drafted is already in the draft store; this only reports. */
export const finishControlTool: AgentTool = {
	declaration: {
		name: 'finish_control',
		description:
			'End your task for this control. Call it once every requested stage has been written with prepare_control_conclusion (passed QA or not), or when you cannot write a stage at all. The drafts are already stored — do not repeat them here.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				summary: { type: Type.STRING, description: 'One or two sentences: what the evidence showed and the rating(s), or why a stage could not be written.' },
			},
			required: ['summary'],
		},
	},
	label: () => 'Finishing',
	run: (args) => Promise.resolve({ terminal: true, output: { summary: str(args.summary) || 'Done.' }, summary: 'Finished' }),
};

/**
 * The chat agent's way to write conclusions: hands a set of controls to the drafting runner, which
 * works on each in its own isolated context (in parallel), then shows the user ONE review of all
 * the drafts and saves what is approved. The agent only receives the outcome.
 */
export const draftControlsTool: AgentTool = {
	declaration: {
		name: 'draft_controls',
		description:
			'Write (or rewrite) Stage 1 and/or Stage 2 conclusions for one or more controls. Each control is researched, written and QA-checked in its own isolated context, several at a time; the user then reviews all drafts in one card and approved ones are saved. Use exact control numbers (resolve them with find_controls first). Put per-control instructions from the user in `instructions`, and anything that applies to all of them in `guidance`. Returns what was saved, rejected (with comments) or not proposed.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				controls: {
					type: Type.ARRAY,
					items: {
						type: Type.OBJECT,
						properties: {
							number: { type: Type.STRING, description: 'Exact control number.' },
							stages: { type: Type.ARRAY, items: { type: Type.STRING, enum: VALID_STAGES } },
							instructions: { type: Type.STRING, description: 'Optional: the user\'s instructions for this control, verbatim.' },
						},
						required: ['number', 'stages'],
					},
				},
				guidance: { type: Type.STRING, description: 'Optional: the user\'s instructions that apply to every control.' },
			},
			required: ['controls'],
		},
	},
	label: (a) => `Drafting ${Array.isArray(a.controls) ? a.controls.length : 0} control(s)`,
	run: async (args, ctx) => {
		if (!ctx.drafting) return { ok: false, output: { error: 'Drafting is not available here.' }, summary: 'Drafting unavailable' };
		const items = (Array.isArray(args.controls) ? args.controls : []).map((c) => {
			const r = (c ?? {}) as Record<string, unknown>;
			return {
				controlNumber: str(r.number).trim(),
				stages: (Array.isArray(r.stages) ? r.stages : []).filter((s): s is DraftStage => VALID_STAGES.includes(s as DraftStage)),
				instructions: str(r.instructions),
			};
		}).filter((i) => i.controlNumber && i.stages.length > 0);
		if (items.length === 0) return { ok: false, output: { error: 'controls must list at least one control number with its stages.' }, summary: 'No controls given' };
		const outcome = await ctx.drafting.run({ items, guidance: str(args.guidance) }, ctx);
		return {
			output: { ...outcome, nextStep: outcome.stopped ? 'The run was stopped — report what was done.' : 'Report the outcome to the user in a short summary.' },
			summary: `${outcome.saved.length} saved${outcome.rejected.length > 0 ? `, ${outcome.rejected.length} rejected` : ''}${outcome.notProposed.length > 0 ? `, ${outcome.notProposed.length} not proposed` : ''}`,
		};
	},
};
