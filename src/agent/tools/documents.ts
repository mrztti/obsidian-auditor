import { Type } from '@google/genai';
import type { TFile } from 'obsidian';
import type AuditorPlugin from '../../main';
import type { StoreKind } from '../../main';
import type { SearchResult } from '../../vectorStore';
import { ResearchCache } from '../researchCache';
import { clampInt, str, truncate, type AgentTool } from './types';

// referenceReports is deliberately not a general search/list source: it must only be reached through
// search_reference_style, which wraps every result in an explicit "style only, not evidence" warning —
// mixing it into a general ranked search invites the model to treat a stylistic match as a factual one.
const SOURCES: StoreKind[] = ['standards', 'evidence', 'interviewEvidence', 'writtenControls'];
const CURRENT_EVIDENCE_SOURCES: StoreKind[] = ['evidence', 'interviewEvidence'];

/** Hard ceiling on `limit` — high enough for a sweep across a very large document set, while still bounded. */
const MAX_RESULT_LIMIT = 1000;
/** Characters of result text one `search_documents` call aims to return in total; with many results the per-result excerpt shrinks to fit, instead of the call flooding the context window. */
const RESULT_TEXT_BUDGET_CHARS = 150_000;
const DEFAULT_EXCERPT_CHARS = 1500;
const MIN_EXCERPT_CHARS = 150;

const SOURCE_DESCRIPTION =
	'"standards" = the standards/requirements being audited against; "evidence" = evidence documents supplied by the audited party, current for this audit; "interviewEvidence" = meeting/interview notes and evidence gathered in sessions, current for this audit; "writtenControls" = the control notes themselves, in this audit. For finalized past-engagement reports (style reference only, never evidence), use search_reference_style instead.';

function folderFor(plugin: AuditorPlugin, kind: StoreKind): string {
	const s = plugin.settings;
	if (kind === 'standards') return s.standardsFolder;
	if (kind === 'evidence') return s.evidenceFolder;
	if (kind === 'interviewEvidence') return s.interviewEvidenceFolder;
	if (kind === 'referenceReports') return s.referenceReportsFolder;
	return s.writtenControlsFolder;
}

function inFolder(file: TFile, folder: string): boolean {
	return !folder || file.path.startsWith(`${folder}/`);
}

function label(r: SearchResult): string {
	if (r.page !== undefined) return `${r.sourcePath} (p. ${r.page})`;
	if (r.line !== undefined) return `${r.sourcePath} (L${r.line})`;
	return r.sourcePath;
}

/** Default: current evidence only. Standards and other controls' write-ups must be asked for explicitly — the latter are never evidence, and mixing them in by default let earlier conclusions pass for facts. */
const parseSources = (raw: unknown): StoreKind[] => {
	const picked = (Array.isArray(raw) ? raw : []).filter((s): s is StoreKind => SOURCES.includes(s as StoreKind));
	return picked.length > 0 ? picked : CURRENT_EVIDENCE_SOURCES;
};

/** Page/line part of a result's location, without the path. */
function locationOf(r: SearchResult): string {
	if (r.page !== undefined) return `p. ${r.page}`;
	if (r.line !== undefined) return `L${r.line}`;
	return '';
}

/** Which index a vault file belongs to (null when it is in none of the audit folders). */
function kindOfPath(plugin: AuditorPlugin, file: TFile): StoreKind | null {
	for (const k of SOURCES) {
		const folder = folderFor(plugin, k);
		if (folder && inFolder(file, folder)) return k;
	}
	return null;
}

export const searchDocumentsTool: AgentTool = {
	parallelSafe: true,
	declaration: {
		name: 'search_documents',
		description:
			'Semantic search over the vault\'s indexed documents. By default it searches only CURRENT evidence (evidence documents and interview notes); add "standards" or "writtenControls" to `sources` only when you need requirement text or other controls\' write-ups (never evidence). Write keyword-dense queries (concepts, synonyms, terms likely to appear in the text). Every result has an id (e.g. "ev7") — pass those ids to prepare_control_conclusion as evidence. Use read_document for a whole file.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				query: { type: Type.STRING, description: 'Keyword-dense search query.' },
				sources: { type: Type.ARRAY, items: { type: Type.STRING, enum: SOURCES }, description: `Which indexes to search (default: evidence + interviewEvidence). ${SOURCE_DESCRIPTION}` },
				limit: { type: Type.INTEGER, description: `Maximum number of results per source (default 8, up to ${MAX_RESULT_LIMIT}). Set it to what the question actually needs.` },
				excerptChars: { type: Type.INTEGER, description: `Optional: characters of text to return per result (100–3000). By default each excerpt is up to ${DEFAULT_EXCERPT_CHARS} characters, shortened automatically when there are many results so the whole response stays a manageable size. Ask for short excerpts when you only need to know WHICH documents match, then read_document the relevant ones.` },
			},
			required: ['query'],
		},
	},
	label: (a) => `Searching documents: ${str(a.query)}`,
	run: async (args, ctx) => {
		const query = str(args.query).trim();
		if (!query) return { ok: false, output: { error: 'query is required.' }, summary: 'Empty search query' };
		const limit = clampInt(args.limit, 8, 1, MAX_RESULT_LIMIT);
		const kinds = parseSources(args.sources);

		// Research cache (FR-5.2): an equivalent search (same query/sources/limit) made earlier in this
		// or an earlier chat is reused instead of re-querying the vector store, invalidated automatically
		// if any matched file has since changed.
		const cacheKey = ResearchCache.key('search_documents', { query, kinds: [...kinds].sort(), limit });
		const { value: results, hit } = await ctx.plugin.researchCache.getOrFetch(cacheKey, async () => {
			const perStore = await Promise.all(kinds.map((k) => ctx.plugin.storeFor(k).search(query, limit).catch(() => [] as SearchResult[])));
			const value = perStore
				.flatMap((rs, i) => rs.map((r) => ({ source: kinds[i]!, r })))
				.sort((a, b) => b.r.score - a.r.score);
			return { value, sourceFiles: [...new Set(value.map(({ r }) => r.sourcePath))] };
		});

		const requestedChars = args.excerptChars === undefined ? undefined : clampInt(args.excerptChars, DEFAULT_EXCERPT_CHARS, 100, 3000);
		const excerptChars = requestedChars ?? Math.min(DEFAULT_EXCERPT_CHARS, Math.max(MIN_EXCERPT_CHARS, Math.floor(RESULT_TEXT_BUDGET_CHARS / Math.max(results.length, 1))));
		const shortened = requestedChars === undefined && excerptChars < DEFAULT_EXCERPT_CHARS;
		return {
			output: {
				resultCount: results.length,
				results: results.map(({ source, r }) => ({
					id: ctx.ledger.add({ source, path: r.sourcePath, location: locationOf(r), text: r.text }),
					source,
					location: label(r),
					score: Number(r.score.toFixed(3)),
					text: truncate(r.text, excerptChars),
				})),
				...(shortened ? { note: `Excerpts were shortened to ${excerptChars} characters each to keep this large result manageable. Use read_document on the files that matter for their full text.` } : {}),
				...(results.length === 0 ? { hint: 'Nothing found. The index may be empty or not built yet, or try different terms.' } : {}),
			},
			summary: `${results.length} results across ${kinds.join(', ')}${hit ? ' (cached)' : ''}`,
		};
	},
};

export const listDocumentsTool: AgentTool = {
	parallelSafe: true,
	declaration: {
		name: 'list_documents',
		description:
			'List files in one of the vault\'s document folders, optionally filtered by a substring of the file name/path (e.g. a date or meeting name). Use this to find a specific meeting note or evidence file by name, newest first.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				source: { type: Type.STRING, enum: SOURCES, description: SOURCE_DESCRIPTION },
				nameContains: { type: Type.STRING, description: 'Case-insensitive substring of the path.' },
				limit: { type: Type.INTEGER, description: `Maximum number of files to return (default 30, up to ${MAX_RESULT_LIMIT}). The response always reports the total number of matching files, so raise this when you need to see more of them.` },
			},
			required: ['source'],
		},
	},
	label: (a) => `Listing ${str(a.source)} files${str(a.nameContains) ? ` matching "${str(a.nameContains)}"` : ''}`,
	run: (args, ctx) => {
		const source = str(args.source) as StoreKind;
		if (!SOURCES.includes(source)) return Promise.resolve({ ok: false, output: { error: `source must be one of ${SOURCES.join(', ')}` }, summary: 'Unknown source' });
		const needle = str(args.nameContains).toLowerCase();
		const folder = folderFor(ctx.plugin, source);
		const files = ctx.plugin.app.vault
			.getFiles()
			.filter((f) => inFolder(f, folder) && (!needle || f.path.toLowerCase().includes(needle)))
			.sort((a, b) => b.stat.mtime - a.stat.mtime);
		const limit = clampInt(args.limit, 30, 1, MAX_RESULT_LIMIT);
		return Promise.resolve({
			output: {
				total: files.length,
				files: files.slice(0, limit).map((f) => ({ path: f.path, modified: new Date(f.stat.mtime).toISOString().slice(0, 10), sizeKb: Math.round(f.stat.size / 1024) })),
			},
			summary: `${files.length} files in ${source}`,
		});
	},
};

/** Max characters of one document returned per read — the model can page through longer ones. */
const READ_CHUNK_CHARS = 12000;

export const readDocumentTool: AgentTool = {
	parallelSafe: true,
	declaration: {
		name: 'read_document',
		description:
			'Read a whole document from the vault (markdown, text, PDF, Word or Excel) by its exact path, as returned by search_documents or list_documents. Long documents are returned in pieces: pass `offset` from the previous result\'s `nextOffset` to continue. Each piece gets an id you can pass to prepare_control_conclusion as evidence.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				path: { type: Type.STRING, description: 'Exact vault path.' },
				offset: { type: Type.INTEGER, description: 'Character offset to start from (default 0).' },
			},
			required: ['path'],
		},
	},
	label: (a) => `Reading ${str(a.path)}`,
	run: async (args, ctx) => {
		const path = str(args.path);
		const { vault } = ctx.plugin.app;
		const file = vault.getFileByPath(path);
		if (!file) return { ok: false, output: { error: `No file at "${path}". Use list_documents or search_documents to get exact paths.` }, summary: `File not found: ${path}` };
		const isReference = inFolder(file, ctx.plugin.settings.referenceReportsFolder) && ctx.plugin.settings.referenceReportsFolder !== '';
		const allowed = isReference
			|| SOURCES.some((k) => inFolder(file, folderFor(ctx.plugin, k)))
			|| inFolder(file, ctx.plugin.settings.interviewSessionPlansFolder);
		if (!allowed) return { ok: false, output: { error: 'That file is outside the configured audit folders.' }, summary: 'File outside audit folders' };

		// Research cache (FR-5.2): the parsed text of this file is cached once per path and reused for
		// every offset paged through, across runs — invalidated automatically the moment the file changes.
		const cacheKey = ResearchCache.key('read_document', { path });
		let text: string;
		let hit: boolean;
		try {
			({ value: text, hit } = await ctx.plugin.researchCache.getOrFetch(cacheKey, async () => {
				const pages = await ctx.plugin.storeFor('evidence').readPages(vault, file);
				if (!pages) throw new Error(`Unsupported file type ".${file.extension}".`);
				const joined = pages.length > 1 ? pages.map((p, i) => `--- page/sheet ${i + 1} ---\n${p}`).join('\n\n') : (pages[0] ?? '');
				return { value: joined, sourceFiles: [path] };
			}));
		} catch (e) {
			return { ok: false, output: { error: `Could not read the file: ${String(e)}` }, summary: `Could not read ${path}` };
		}

		const offset = clampInt(args.offset, 0, 0, Math.max(text.length - 1, 0));
		const slice = text.slice(offset, offset + READ_CHUNK_CHARS);
		const end = offset + slice.length;
		const kind = isReference ? null : kindOfPath(ctx.plugin, file);
		// Reference reports never get an evidence id: they can't be cited.
		const id = kind ? ctx.ledger.add({ source: kind, path, location: text.length > READ_CHUNK_CHARS ? `characters ${offset}–${end} of ${text.length}` : '', text: slice }) : undefined;
		return {
			output: {
				...(id ? { id } : {}),
				path,
				totalChars: text.length,
				offset,
				...(isReference ? { warning: 'STYLE REFERENCE ONLY — this is a finalized past-engagement report, not evidence. Do not treat anything below as fact, evidence, or the current status of this audit; it may only inform wording/structure.' } : {}),
				text: slice,
				...(end < text.length ? { nextOffset: end, note: 'Document continues — call read_document again with nextOffset if you need the rest.' } : {}),
			},
			summary: `Read ${path}${isReference ? ' (style reference only)' : ''} (${offset}–${end} of ${text.length} chars)${hit ? ' (cached)' : ''}`,
		};
	},
};
