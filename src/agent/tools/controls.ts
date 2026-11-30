import { Type } from '@google/genai';
import { CONTROL_RATINGS, CONTROL_STATUSES } from '../../controlNote';
import { summarizeControl } from '../controlStore';
import { proposeChanges } from '../proposal';
import type { DraftStage } from '../types';
import { clampInt, str, type AgentTool } from './types';

export const findControlsTool: AgentTool = {
	parallelSafe: true,
	declaration: {
		name: 'find_controls',
		description:
			'Resolve what the user is talking about to concrete controls. Give it the user\'s own words (a control number like "4.2.1", a topic, a phrase from the control text) and/or filters. Ranks by control number, keyword and semantic match. Returns short summaries only — call get_controls to read the full records. NEVER guess control numbers; always resolve them here first.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				query: { type: Type.STRING, description: 'Free-text description or control number(s). Optional if filters are given.' },
				session: { type: Type.STRING, description: 'Only controls in this exact session.' },
				status: { type: Type.STRING, enum: CONTROL_STATUSES, description: 'Only controls with this status.' },
				standard: { type: Type.STRING, description: 'Only controls whose standard contains this text.' },
				rating: { type: Type.STRING, enum: CONTROL_RATINGS.filter(Boolean), description: 'Only controls whose ToD or ToE rating equals this.' },
				limit: { type: Type.INTEGER, description: 'Max results (default 15, max 50).' },
			},
		},
	},
	label: (a) => `Looking up controls${str(a.query) ? `: ${str(a.query)}` : ' by filter'}`,
	run: async (args, ctx) => {
		const limit = clampInt(args.limit, 15, 1, 50);
		const { matches, total } = await ctx.controls.find(
			str(args.query),
			{ session: str(args.session), status: str(args.status), standard: str(args.standard), rating: str(args.rating) },
			limit,
		);
		return {
			output: {
				totalMatches: total,
				returned: matches.length,
				controls: matches.map((m) => ({ ...summarizeControl(m.entry), matchScore: Math.round(m.score), matchedOn: m.reason })),
				...(matches.length === 0 ? { hint: 'No matches. Try different wording, fewer words, or drop filters.' } : {}),
			},
			summary: matches.length === 0 ? 'No controls matched' : `${matches.length} of ${total} controls: ${matches.slice(0, 5).map((m) => m.entry.record.number).join(', ')}${matches.length > 5 ? '…' : ''}`,
		};
	},
};

export const getControlsTool: AgentTool = {
	parallelSafe: true,
	declaration: {
		name: 'get_controls',
		description:
			'Read the full, current record of one or more controls (requirement text, Stage 1 / Stage 2 conclusions, ratings, ready flags, status, session, dated comments). Required before proposing changes to a control — your edit is checked against what you read here.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				numbers: { type: Type.ARRAY, items: { type: Type.STRING }, description: 'Exact control numbers, as returned by find_controls (max 10).' },
			},
			required: ['numbers'],
		},
	},
	label: (a) => `Reading controls: ${Array.isArray(a.numbers) ? (a.numbers as string[]).join(', ') : ''}`,
	run: async (args, ctx) => {
		const numbers = (Array.isArray(args.numbers) ? (args.numbers as unknown[]) : []).filter((n): n is string => typeof n === 'string').slice(0, 10);
		if (numbers.length === 0) return { ok: false, output: { error: 'numbers must be a non-empty array of strings.' }, summary: 'No control numbers given' };
		const { found, missing } = await ctx.controls.load(numbers);
		return {
			ok: found.length > 0,
			output: {
				controls: found.map((e) => ({ ...e.record, comments: e.record.comments.map((c) => (c.date ? `${c.date}: ${c.text}` : c.text)) })),
				...(missing.length > 0 ? { notFound: missing, hint: 'Use find_controls to resolve the right numbers.' } : {}),
			},
			summary: `Read ${found.map((e) => e.record.number).join(', ') || 'nothing'}${missing.length > 0 ? ` (not found: ${missing.join(', ')})` : ''}`,
		};
	},
};

const STAGE_LABEL: Record<DraftStage, string> = { stage1: 'Stage 1', stage2: 'Stage 2' };
const VALID_STAGES: DraftStage[] = ['stage1', 'stage2'];

/** The only way anything is written to a control. Conclusions and ratings are proposed BY DRAFT KEY — the agent never re-types them. */
export const proposeChangesTool: AgentTool = {
	declaration: {
		name: 'propose_control_changes',
		description:
			'Submit work for the user to review — the ONLY way to modify controls; nothing is written until the user approves each item. Conclusions and ratings are proposed from stored drafts via `drafts` (by control number and stage — do NOT retype any text). Use `changes` only for other fields (status, session, …). Drafts flagged by QA are shown with QA\'s findings for the reviewer to decide. The result lists what was saved and what was rejected (with the reviewer\'s comment).',
		parameters: {
			type: Type.OBJECT,
			properties: {
				summary: { type: Type.STRING, description: 'Two or three sentences for the user: what is being proposed and why.' },
				drafts: {
					type: Type.ARRAY,
					description: 'Stored drafts to propose.',
					items: {
						type: Type.OBJECT,
						properties: {
							controlId: { type: Type.STRING },
							stages: { type: Type.ARRAY, items: { type: Type.STRING, enum: VALID_STAGES } },
						},
						required: ['controlId', 'stages'],
					},
				},
				changes: {
					type: Type.ARRAY,
					description: 'Edits to fields OTHER than conclusions and ratings. The control must have been read with get_controls.',
					items: {
						type: Type.OBJECT,
						properties: {
							number: { type: Type.STRING, description: 'Exact control number.' },
							fields: {
								type: Type.OBJECT,
								description: 'Only the fields to change, with their complete new values.',
								properties: {
									standard: { type: Type.STRING },
									topic: { type: Type.STRING },
									control: { type: Type.STRING },
									auditGuidance: { type: Type.STRING, description: 'Edit only if the user asks to change the guidance itself.' },
									session: { type: Type.STRING },
									assignedMember: { type: Type.STRING },
									status: { type: Type.STRING, enum: CONTROL_STATUSES },
									todReady: { type: Type.BOOLEAN },
									toeReady: { type: Type.BOOLEAN },
								},
							},
						},
						required: ['number'],
					},
				},
			},
			required: ['summary'],
		},
	},
	label: () => 'Preparing changes for your review',
	run: async (args, ctx) => {
		const refs = (Array.isArray(args.drafts) ? args.drafts : []).map((d) => {
			const r = (d ?? {}) as Record<string, unknown>;
			const stages = (Array.isArray(r.stages) ? r.stages : []).filter((s): s is DraftStage => VALID_STAGES.includes(s as DraftStage));
			return { controlNumber: str(r.controlId).trim(), stages };
		}).filter((r) => r.controlNumber && r.stages.length > 0);
		const result = await proposeChanges(
			{
				plugin: ctx.plugin,
				controls: ctx.controls,
				drafts: ctx.drafts,
				host: ctx.host,
				scopeControls: ctx.scopeControls,
				burn: ctx.isBurnActive(),
				model: ctx.isBurnActive() ? ctx.plugin.settings.boostedModel.trim() || undefined : undefined,
				recordUsage: (meta) => { ctx.recordUsage(meta); },
				callWithRecovery: (fn) => ctx.callWithRecovery(fn),
			},
			{ summary: str(args.summary), drafts: refs, fieldChanges: Array.isArray(args.changes) ? args.changes : [] },
		);
		if (result.error) {
			return {
				ok: false,
				output: { error: result.error, ...(result.stale.length > 0 ? { staleDrafts: result.stale } : {}), ...(result.missing.length > 0 ? { missingDrafts: result.missing } : {}) },
				summary: `Not proposed: ${result.error}`,
			};
		}
		const label = (x: { controlNumber: string; stage: DraftStage | 'general' }) => `${x.controlNumber}${x.stage === 'general' ? '' : ` (${STAGE_LABEL[x.stage]})`}`;
		return {
			output: {
				saved: result.saved.map(label),
				rejectedByUser: result.rejected.map((r) => ({ item: label(r), comment: r.comment })),
				...(result.failed.length > 0 ? { failedToSave: result.failed } : {}),
				...(result.stale.length > 0 ? { staleDrafts: result.stale, staleNote: 'These controls changed since they were drafted — redraft them before proposing.' } : {}),
				...(result.missing.length > 0 ? { missingDrafts: result.missing } : {}),
				nextStep: result.undecided
					? 'The review was cancelled before a decision — stop and report.'
					: result.rejected.some((r) => r.comment)
						? 'Redraft ONLY the rejected items that have a comment, using the comment as requestedChanges, then propose just those again. Leave rejections without a comment as they are.'
						: 'Write a short final summary for the user.',
			},
			summary: result.undecided ? 'Review cancelled' : `Saved ${result.saved.length}${result.rejected.length > 0 ? `, rejected ${result.rejected.length}` : ''}${result.failed.length > 0 ? `, failed ${result.failed.length}` : ''}`,
		};
	},
};
