import { Type } from '@google/genai';
import { AGENT_WRITABLE_CATEGORIES } from '../memory';
import type { AgentMemoryItem, MemoryCategory } from '../../settings';
import { str, type AgentTool } from './types';

/**
 * Writes one durable fact to persistent agent memory (FR-6.3) — survives across chat sessions,
 * unlike the conversation itself. Only for things CONFIRMED from evidence this run, with a
 * citation; never a draft, an assumption, or something still unresolved. `acceptedConclusion` and
 * `acceptedDecision` are deliberately not writable here — those are stamped automatically, only
 * once the user has actually approved something, so they stay trustworthy as genuinely accepted.
 */
export const rememberFactTool: AgentTool = {
	declaration: {
		name: 'remember_fact',
		description:
			`Store one durable, structured fact in persistent memory so future chat sessions don't need to re-research it — e.g. stable engagement/control-framework metadata, or a document fact confirmed from current evidence (with its source). Only for things you have actually CONFIRMED this run, never a draft, assumption, or anything still unresolved — see the "assumptions"/"unresolvedIssues" fields on prepare_control_conclusion for those instead. Writable categories: ${AGENT_WRITABLE_CATEGORIES.join(', ')}. A later call with "supersedes" replaces an outdated fact without losing the record that it once said something else.`,
		parameters: {
			type: Type.OBJECT,
			properties: {
				category: { type: Type.STRING, enum: AGENT_WRITABLE_CATEGORIES, description: '"engagementConfig" = stable facts about this engagement/vault setup; "controlFrameworkMetadata" = facts about the standard/framework itself; "stableDocumentFact" = a specific confirmed fact from a document; "thematicEvidenceMap" = which evidence covers which recurring theme/topic across controls.' },
				content: { type: Type.STRING, description: 'Short, structured statement of the fact — one or two sentences, not a transcript or draft text.' },
				provenance: { type: Type.STRING, description: 'Exact source: a file path, control number, or tool result this came from. Required — never write a fact without one.' },
				supersedes: { type: Type.STRING, description: 'The memory item id (from a recall_memory result) this replaces, if updating an outdated fact. Omit when writing a new one.' },
			},
			required: ['category', 'content', 'provenance'],
		},
	},
	label: (a) => `Remembering: ${str(a.content).slice(0, 60)}`,
	run: async (args, ctx) => {
		const category = str(args.category) as MemoryCategory;
		if (!AGENT_WRITABLE_CATEGORIES.includes(category)) {
			return { ok: false, output: { error: `category must be one of: ${AGENT_WRITABLE_CATEGORIES.join(', ')}.` }, summary: 'Invalid memory category' };
		}
		const content = str(args.content).trim();
		const provenance = str(args.provenance).trim();
		if (!content) return { ok: false, output: { error: 'content is required.' }, summary: 'Empty fact' };
		if (!provenance) return { ok: false, output: { error: 'provenance is required — cite the file/control/tool this fact came from.' }, summary: 'Missing provenance' };

		const item = await ctx.memory.remember(category, content, provenance, { supersedes: str(args.supersedes) || undefined });
		return {
			output: { id: item.id, category: item.category, version: item.version },
			summary: `Remembered (${category}): ${content.slice(0, 80)}`,
		};
	},
};

export const recallMemoryTool: AgentTool = {
	parallelSafe: true,
	declaration: {
		name: 'recall_memory',
		description:
			'Semantic search over persistent agent memory — durable facts carried over from earlier chat sessions (engagement/control-framework metadata, accepted conclusions/decisions incl. reviewer rejections and why, confirmed document facts, thematic evidence maps). Describe what you are looking for in natural language in `query`; items come back ranked by relevance with a similarity score. YOU decide how many you need with `limit` (omit it to get every live item, ranked). Check this BEFORE researching something that may already be known; it is never a substitute for verifying CURRENT compliance status from current evidence.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				query: { type: Type.STRING, description: 'What you want to recall, in natural language (e.g. "reviewer rejections about access review conclusions"). Results are ranked by semantic relevance to this.' },
				limit: { type: Type.INTEGER, description: 'How many of the most relevant items to return. Small for a focused lookup, larger for a broad sweep. Omit to return all matching items.' },
				category: { type: Type.STRING, description: 'Optional: restrict to one category.' },
				text: { type: Type.STRING, description: 'Optional exact filter: only items whose fact/provenance contains this substring.' },
			},
		},
	},
	label: (a) => `Recalling memory${str(a.query) || str(a.text) ? `: ${str(a.query) || str(a.text)}` : ''}`,
	run: async (args, ctx) => {
		const category = (str(args.category) as MemoryCategory | '') || undefined;
		const query = str(args.query).trim();
		const text = str(args.text).trim().toLowerCase();
		const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.max(1, Math.floor(args.limit)) : undefined;

		let ranked: { item: AgentMemoryItem; score?: number }[];
		if (query) {
			ranked = await ctx.memory.search(query, { category });
		} else {
			// No query: nothing to rank by, so list in the order written (oldest first is meaningless to the agent; newest first is).
			ranked = ctx.memory.query({ category }).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((item) => ({ item }));
		}
		if (text) ranked = ranked.filter(({ item }) => item.content.toLowerCase().includes(text) || item.provenance.toLowerCase().includes(text));
		const total = ranked.length;
		if (limit !== undefined) ranked = ranked.slice(0, limit);
		return {
			output: {
				count: ranked.length,
				totalMatching: total,
				items: ranked.map(({ item: m, score }) => ({ id: m.id, category: m.category, content: m.content, provenance: m.provenance, version: m.version, createdAt: m.createdAt, ...(score !== undefined ? { relevance: Number(score.toFixed(3)) } : {}) })),
				...(ranked.length === 0 ? { hint: 'Nothing remembered yet for this — research it normally.' } : {}),
			},
			summary: `${ranked.length} memory item(s) recalled`,
		};
	},
};
