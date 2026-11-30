import { Type } from '@google/genai';
import type { StoreKind } from '../../main';
import type { SearchResult } from '../../vectorStore';
import { buildWritingContext, writingRulesHash } from '../../writing/writingContext';
import { ResearchCache } from '../researchCache';
import type { DraftStage } from '../types';
import { str, truncate, type AgentTool } from './types';

const EVIDENCE_KINDS: StoreKind[] = ['evidence', 'interviewEvidence'];
const VALID_STAGES: DraftStage[] = ['stage1', 'stage2'];
/** How much of each passage the AGENT sees — the full text stays in the evidence ledger for the writer and QA. */
const PREVIEW_CHARS = 400;

interface Candidate {
	source: StoreKind;
	path: string;
	location: string;
	text: string;
}

interface Selection {
	selected: (Candidate & { relevance: string })[];
	gaps: string[];
	queries: string[];
}

function locationOf(r: SearchResult): string {
	if (r.page !== undefined) return `p. ${r.page}`;
	if (r.line !== undefined) return `L${r.line}`;
	return '';
}

/**
 * One call that does a control's whole first research pass: generates several search queries from
 * the control (aware of what the writing rules will need), searches current evidence and interview
 * notes with each, de-duplicates, and has the model keep only the passages that genuinely bear on
 * the requirement — plus a list of what nothing covers. Results land in the evidence ledger, so the
 * agent passes their ids straight to prepare_control_conclusion. Cached per control/rules version
 * and invalidated when any source file changes.
 */
export const findEvidenceTool: AgentTool = {
	parallelSafe: true,
	declaration: {
		name: 'find_evidence',
		description:
			'Find the current evidence (evidence documents and interview notes) for one control in a single step: it writes several search queries from the control text, searches, and keeps only passages that genuinely bear on the requirement, most useful first. Returns evidence ids with short previews, and the parts of the requirement nothing covers. Use it FIRST for a control; then use search_documents/read_document only for specific gaps. Pass `focus` to target one aspect (e.g. a gap you want to close).',
		parameters: {
			type: Type.OBJECT,
			properties: {
				controlId: { type: Type.STRING, description: 'Exact control number.' },
				stages: { type: Type.ARRAY, items: { type: Type.STRING, enum: VALID_STAGES }, description: 'Stage(s) being written — Stage 2 leans on interview notes and walkthroughs.' },
				focus: { type: Type.STRING, description: 'Optional: a specific aspect or gap to search for.' },
				limit: { type: Type.INTEGER, description: 'Optional: return at most this many passages. Omit to get every passage judged relevant.' },
			},
			required: ['controlId', 'stages'],
		},
	},
	label: (a) => `Finding evidence for ${str(a.controlId)}${str(a.focus) ? `: ${str(a.focus)}` : ''}`,
	run: async (args, ctx) => {
		const controlId = str(args.controlId).trim();
		const stages = (Array.isArray(args.stages) ? args.stages : []).filter((s): s is DraftStage => VALID_STAGES.includes(s as DraftStage));
		if (!controlId || stages.length === 0) return { ok: false, output: { error: 'controlId and stages are required.' }, summary: 'Missing control id or stages' };
		const focus = str(args.focus).trim();
		const { found } = await ctx.controls.load([controlId]);
		const record = found[0]?.record;
		if (!record) return { ok: false, output: { error: `Control ${controlId} not found.` }, summary: `Control ${controlId} not found` };

		const model = ctx.isBurnActive() ? ctx.plugin.settings.boostedModel.trim() || undefined : undefined;
		const writingContext = buildWritingContext(ctx.plugin, { stages, purpose: 'retrieve', guidance: record.auditGuidance });
		const perQuery = Math.max(5, ctx.plugin.settings.maxResults);
		const cacheKey = ResearchCache.key('find_evidence', { control: record.control, guidance: record.auditGuidance, stages: [...stages].sort(), focus, rules: writingRulesHash(ctx.plugin), perQuery });

		const { value, hit } = await ctx.plugin.researchCache.getOrFetch<Selection>(cacheKey, async () => {
			const q = await ctx.callWithRecovery(() => ctx.plugin.geminiGenerate.generateEvidenceQueries({ controlText: record.control, stages, focus, writingContext }, model));
			ctx.recordUsage(q.usage);
			const queries = [...new Set([...(focus ? [focus] : []), record.control.slice(0, 500), ...q.queries])];

			const candidates: Candidate[] = [];
			const seen = new Set<string>();
			const searches = queries.flatMap((query) => EVIDENCE_KINDS.map(async (kind) => ({ kind, results: await ctx.plugin.storeFor(kind).search(query, perQuery).catch(() => [] as SearchResult[]) })));
			for (const { kind, results } of await Promise.all(searches)) {
				for (const r of results) {
					const key = `${r.sourcePath}\u0000${locationOf(r)}\u0000${r.text.slice(0, 120)}`;
					if (seen.has(key)) continue;
					seen.add(key);
					candidates.push({ source: kind, path: r.sourcePath, location: locationOf(r), text: r.text });
				}
			}
			if (candidates.length === 0) return { value: { selected: [], gaps: ['No evidence or interview notes matched any query.'], queries }, sourceFiles: [] };

			const pick = await ctx.callWithRecovery(() => ctx.plugin.geminiGenerate.selectEvidenceForControl({
				controlText: record.control,
				stages,
				focus,
				writingContext,
				candidates: candidates.map((c, index) => ({ index, label: `${c.path.split('/').pop() ?? c.path}${c.location ? ` (${c.location})` : ''} [${c.source}]`, text: c.text })),
			}, model));
			ctx.recordUsage(pick.usage);
			const selected = pick.selected
				.filter((s) => Number.isInteger(s.index) && s.index >= 0 && s.index < candidates.length)
				.map((s) => ({ ...candidates[s.index]!, relevance: s.relevance }));
			return { value: { selected, gaps: pick.gaps, queries }, sourceFiles: [...new Set(candidates.map((c) => c.path))] };
		});

		const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) && args.limit > 0 ? Math.floor(args.limit) : undefined;
		const shown = limit === undefined ? value.selected : value.selected.slice(0, limit);
		const items = shown.map((c) => ({
			id: ctx.ledger.add({ source: c.source, path: c.path, location: c.location, text: c.text }),
			file: c.path.split('/').pop() ?? c.path,
			...(c.location ? { location: c.location } : {}),
			source: c.source,
			relevance: c.relevance,
			preview: truncate(c.text, PREVIEW_CHARS),
		}));
		// Even an empty result counts as having searched current evidence (an honest gap conclusion is then possible).
		ctx.ledger.searchedCurrentEvidence = true;
		return {
			output: {
				controlId: record.number,
				evidence: items,
				...(value.selected.length > shown.length ? { moreAvailable: value.selected.length - shown.length } : {}),
				uncovered: value.gaps,
				nextStep: 'Pass the ids that matter to prepare_control_conclusion. Search further (search_documents with a focused query, or find_evidence with `focus`) only for a gap that a document could plausibly cover.',
			},
			summary: `${items.length} relevant passage${items.length === 1 ? '' : 's'} for ${record.number}${value.gaps.length > 0 ? `, ${value.gaps.length} gap${value.gaps.length === 1 ? '' : 's'}` : ''}${hit ? ' (cached)' : ''}`,
		};
	},
};
