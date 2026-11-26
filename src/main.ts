import { promises as fs } from 'fs';
import { FileSystemAdapter, Notice, Plugin, TFile, normalizePath } from 'obsidian';
import {
	AuditorSettings,
	DEFAULT_SETTINGS,
	AuditorSettingTab,
	type AgentMemoryItem,
} from './settings';
import { AuditVectorStore, type IndexSummary } from './vectorStore';
import { EvidenceGoalIndex } from './evidenceGoalIndex';
import { GeminiEmbeddings } from './geminiEmbeddings';
import { GeminiGenerate } from './geminiGenerate';
import { AuditorView, AUDITOR_VIEW_TYPE } from './auditorView';
import { ControlsView, CONTROLS_VIEW_TYPE } from './controlsView';
import { ReviewerView, REVIEWER_VIEW_TYPE } from './reviewer/reviewerView';
import { ControlsDashboardView, CONTROLS_DASHBOARD_VIEW_TYPE } from './controlsDashboardView';
import { ControlDetailView, CONTROL_DETAIL_VIEW_TYPE } from './controlDetailView';
import { SessionPlanView, SESSION_PLAN_VIEW_TYPE } from './sessionPlanView';
import { AgentChatView, AGENT_CHAT_VIEW_TYPE } from './agent/chatView';
import { AsyncMutex } from './asyncMutex';
import { DraftQueue } from './agent/draftQueue';
import { ResearchCache } from './agent/researchCache';
import { AgentMemoryStore } from './agent/memory';
import { MemoryIndex } from './agent/memoryIndex';
import { AgentBus } from './swarm/bus';
import { SwarmOrchestrator } from './swarm/orchestrator';
import { SwarmOutboxView, SWARM_OUTBOX_VIEW_TYPE } from './swarm/outboxView';
import { SwarmGraphView, SWARM_GRAPH_VIEW_TYPE } from './swarm/graphView';
import { CoordinatorView, COORDINATOR_VIEW_TYPE } from './swarm/coordinatorView';
import { RapidFireStore } from './rapidFire/store';
import { RapidFireView, RAPID_FIRE_VIEW_TYPE } from './rapidFire/view';
import { SessionPlanPickerModal } from './sessionPlanPickerModal';
import { FileExplorerDecorator } from './fileExplorerDecorator';
import { AddControlModal } from './addControlModal';
import { RateLimiter } from './rateLimiter';
import { buildControlNoteContent, sanitizeFileTitle, type ControlRecord } from './controlNote';
import {
	buildEvidenceGoalFileContent,
	buildSessionPlanRefContent,
	parseEvidenceGoalFileContent,
	parseSessionPlanRefContent,
	sanitizeSessionFileName,
	type EvidenceGoal,
	type InterviewSessionPlan,
} from './evidenceGoal';
import {
	buildEvidenceResultContent,
	emptyEvidenceResult,
	parseEvidenceResultContent,
	type EvidenceResult,
} from './evidenceResult';

const log = (...args: unknown[]) => console.debug('[Auditor]', ...args);

export type StoreKind = 'standards' | 'evidence' | 'writtenControls' | 'interviewEvidence' | 'referenceReports';

export default class AuditorPlugin extends Plugin {
	settings!: AuditorSettings;
	standardsIndex!: AuditVectorStore;
	evidenceIndex!: AuditVectorStore;
	writtenControlsIndex!: AuditVectorStore;
	interviewEvidenceIndex!: AuditVectorStore;
	referenceReportsIndex!: AuditVectorStore;
	evidenceGoalIndex!: EvidenceGoalIndex;
	geminiGenerate!: GeminiGenerate;
	fileExplorerDecorator!: FileExplorerDecorator;
	rateLimiter!: RateLimiter;
	/** Paces the Rapid Fire engine's own Gemini generation calls — see `rapidFireMaxRequestsPerSecond`. */
	rapidFireRateLimiter!: RateLimiter;
	/** Drafting targets queued from the Controls view, reviewed and launched from the chat panel's queue drawer. */
	draftQueue = new DraftQueue();
	/** Several chat agents can run at once: their disk writes of `data.json` / `agent-memory.json` go through this so two saves never interleave. */
	private persistLock = new AsyncMutex();
	/** Held while an agent applies approved edits (read → compare → write), so two agents can never both pass the "note unchanged" check and then overwrite each other. */
	readonly vaultWriteLock = new AsyncMutex();
	/** Every Rapid Fire batch this session — see `RapidFireStore` (Epic 8). */
	rapidFireStore = new RapidFireStore();
	/** Caches agent research-tool results across runs/chats — see `ResearchCache` (FR-5.2). */
	researchCache!: ResearchCache;
	/** Durable agent facts that survive across chat sessions — see `AgentMemoryStore` (FR-6.3). */
	agentMemory!: AgentMemoryStore;
	/** Semantic retrieval over every agent's memory items — see `MemoryIndex`. */
	memoryIndex!: MemoryIndex;
	/** The control-writing agent swarm (orchestrator + reader/writer/verifier agents) — see `src/swarm/`. */
	swarm!: SwarmOrchestrator;

	/** Shorthand for `this.swarm.bus` — the message bus swarm-messaging tools (`request_evidence` etc.) address themselves on. */
	get swarmBus(): AgentBus {
		return this.swarm.bus;
	}

	async onload() {
		log('onload: plugin loading');
		await this.loadSettings();
		await this.loadAgentMemoryFile();

		this.researchCache = new ResearchCache(this);
		this.agentMemory = new AgentMemoryStore(this);
		this.swarm = new SwarmOrchestrator(this);

		this.rateLimiter = new RateLimiter(
			this.settings.maxRequestsPerSecond,
			this.settings.gradualRampUp,
		);
		// Separate from `rateLimiter` (embeddings/indexing) on purpose: generation calls are a
		// different Gemini quota, and Rapid Fire's own pacing shouldn't compete with or be throttled
		// by whatever indexing happens to be doing at the same time.
		this.rapidFireRateLimiter = new RateLimiter(this.settings.rapidFireMaxRequestsPerSecond, false);
		const embeddings = new GeminiEmbeddings(
			this.settings.geminiApiKey,
			this.settings.embeddingModel,
			this.rateLimiter,
		);
		this.memoryIndex = new MemoryIndex(embeddings);
		this.geminiGenerate = new GeminiGenerate(
			this.settings.geminiApiKey,
			this.settings.generationModel,
		);

		const dataRoot = this.getPluginDataFolder();
		this.standardsIndex = new AuditVectorStore(
			embeddings,
			`${dataRoot}/vector-index/standards`,
			this.settings.chunkWords,
			this.settings.maxConcurrentIndexing,
		);
		this.evidenceIndex = new AuditVectorStore(
			embeddings,
			`${dataRoot}/vector-index/evidence`,
			this.settings.chunkWords,
			this.settings.maxConcurrentIndexing,
		);
		this.writtenControlsIndex = new AuditVectorStore(
			embeddings,
			`${dataRoot}/vector-index/written-controls`,
			this.settings.chunkWords,
			this.settings.maxConcurrentIndexing,
		);
		this.interviewEvidenceIndex = new AuditVectorStore(
			embeddings,
			`${dataRoot}/vector-index/interview-evidence`,
			this.settings.chunkWords,
			this.settings.maxConcurrentIndexing,
		);
		this.referenceReportsIndex = new AuditVectorStore(
			embeddings,
			`${dataRoot}/vector-index/reference-reports`,
			this.settings.chunkWords,
			this.settings.maxConcurrentIndexing,
		);
		this.evidenceGoalIndex = new EvidenceGoalIndex(
			embeddings,
			`${dataRoot}/vector-index/evidence-goals`,
		);

		this.fileExplorerDecorator = new FileExplorerDecorator(this);
		this.app.workspace.onLayoutReady(() => {
			this.fileExplorerDecorator.scheduleRefresh();
		});
		this.registerEvent(
			this.app.workspace.on('layout-change', () => {
				this.fileExplorerDecorator.scheduleRefresh();
			}),
		);
		this.registerEvent(
			this.app.vault.on('create', () => {
				this.fileExplorerDecorator.scheduleRefresh();
			}),
		);
		this.registerEvent(
			this.app.vault.on('delete', () => {
				this.fileExplorerDecorator.scheduleRefresh();
			}),
		);
		this.registerEvent(
			this.app.vault.on('rename', () => {
				this.fileExplorerDecorator.scheduleRefresh();
			}),
		);

		this.registerView(
			AUDITOR_VIEW_TYPE,
			(leaf) => new AuditorView(leaf, this),
		);
		this.registerView(
			CONTROLS_VIEW_TYPE,
			(leaf) => new ControlsView(leaf, this),
		);
		this.registerView(
			CONTROLS_DASHBOARD_VIEW_TYPE,
			(leaf) => new ControlsDashboardView(leaf, this),
		);
		this.registerView(
			REVIEWER_VIEW_TYPE,
			(leaf) => new ReviewerView(leaf, this),
		);
		this.registerView(
			CONTROL_DETAIL_VIEW_TYPE,
			(leaf) => new ControlDetailView(leaf, this),
		);
		this.registerView(
			SESSION_PLAN_VIEW_TYPE,
			(leaf) => new SessionPlanView(leaf, this),
		);

		this.registerView(
			AGENT_CHAT_VIEW_TYPE,
			(leaf) => new AgentChatView(leaf, this),
		);
		this.registerView(
			RAPID_FIRE_VIEW_TYPE,
			(leaf) => new RapidFireView(leaf, this),
		);
		this.registerView(
			SWARM_OUTBOX_VIEW_TYPE,
			(leaf) => new SwarmOutboxView(leaf, this),
		);
		this.registerView(
			SWARM_GRAPH_VIEW_TYPE,
			(leaf) => new SwarmGraphView(leaf, this),
		);
		this.registerView(
			COORDINATOR_VIEW_TYPE,
			(leaf) => new CoordinatorView(leaf, this),
		);

		this.addRibbonIcon('message-square', 'Open auditor chat', () => {
			void this.activateChatView();
		});

		this.addRibbonIcon('bot', 'Open auditor', () => {
			void this.activateAuditorView();
		});

		this.addRibbonIcon('list-checks', 'Open controls', () => {
			void this.activateControlsView();
		});

		this.addRibbonIcon('pie-chart', 'Open controls dashboard', () => {
			void this.activateControlsDashboardView();
		});

		this.addRibbonIcon('clipboard-check', 'Open reviewer', () => {
			void this.activateReviewerView();
		});

		this.addRibbonIcon('file-plus', 'Add control', () => {
			new AddControlModal(this.app, (record) => {
				void this.saveControlNote(record);
			}).open();
		});

		this.addRibbonIcon('layout-list', 'Open session plan', () => {
			new SessionPlanPickerModal(this.app, this).open();
		});

		this.addRibbonIcon('git-branch', 'Open swarm coordinator', () => {
			void this.activateCoordinatorView();
			void this.activateSwarmGraphView();
		});

		this.addCommand({
			id: 'open-auditor',
			name: 'Open main view',
			callback: () => {
				void this.activateAuditorView();
			},
		});

		this.addCommand({
			id: 'open-chat',
			name: 'Open chat',
			callback: () => {
				void this.activateChatView();
			},
		});

		this.addCommand({
			id: 'open-controls',
			name: 'Open controls',
			callback: () => {
				void this.activateControlsView();
			},
		});

		this.addCommand({
			id: 'open-controls-dashboard',
			name: 'Open controls dashboard',
			callback: () => {
				void this.activateControlsDashboardView();
			},
		});

		this.addCommand({
			id: 'open-reviewer',
			name: 'Open reviewer',
			callback: () => {
				void this.activateReviewerView();
			},
		});

		this.addCommand({
			id: 'open-session-plan',
			name: 'Open session plan',
			callback: () => {
				new SessionPlanPickerModal(this.app, this).open();
			},
		});

		this.addCommand({
			id: 'open-swarm-coordinator',
			name: 'Open swarm coordinator',
			callback: () => {
				void this.activateCoordinatorView();
				void this.activateSwarmGraphView();
			},
		});

		this.addCommand({
			id: 'open-swarm-outbox',
			name: 'Open swarm outbox',
			callback: () => {
				void this.activateSwarmOutboxView();
			},
		});

		this.addCommand({
			id: 'add-control',
			name: 'Add control',
			callback: () => {
				new AddControlModal(this.app, (record) => {
					void this.saveControlNote(record);
				}).open();
			},
		});

		this.addCommand({
			id: 'reindex-standards',
			name: 'Re-index standards',
			callback: () => {
				void this.runIndexing('standards');
			},
		});

		this.addCommand({
			id: 'reindex-evidence',
			name: 'Re-index evidence',
			callback: () => {
				void this.runIndexing('evidence');
			},
		});

		this.addCommand({
			id: 'reindex-written-controls',
			name: 'Re-index written controls',
			callback: () => {
				void this.runIndexing('writtenControls');
			},
		});

		this.addCommand({
			id: 'reindex-interview-evidence',
			name: 'Re-index interview evidence',
			callback: () => {
				void this.runIndexing('interviewEvidence');
			},
		});

		this.addCommand({
			id: 'reindex-reference-reports',
			name: 'Re-index reference reports',
			callback: () => {
				void this.runIndexing('referenceReports');
			},
		});

		this.addCommand({
			id: 'reindex-evidence-goals',
			name: 'Re-index evidence goals',
			callback: () => {
				void this.reindexEvidenceGoals();
			},
		});

		this.addSettingTab(new AuditorSettingTab(this.app, this));
	}

	onunload() {
		log('onunload: plugin unloading');
	}

	/** Absolute path to this plugin's own data folder, used to persist the vector indexes as plain files. */
	private getPluginDataFolder(): string {
		const adapter = this.app.vault.adapter;
		if (!(adapter instanceof FileSystemAdapter)) {
			throw new Error(
				'Auditor requires the desktop app (FileSystemAdapter) to persist its index.',
			);
		}
		const relativePath = `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
		return adapter.getFullPath(relativePath);
	}

	storeFor(kind: StoreKind): AuditVectorStore {
		if (kind === 'standards') return this.standardsIndex;
		if (kind === 'evidence') return this.evidenceIndex;
		if (kind === 'interviewEvidence') return this.interviewEvidenceIndex;
		if (kind === 'referenceReports') return this.referenceReportsIndex;
		return this.writtenControlsIndex;
	}

	/** Applies the current `maxConcurrentIndexing` setting to all stores; called whenever the setting changes. */
	updateIndexingConcurrency(): void {
		for (const kind of ['standards', 'evidence', 'writtenControls', 'interviewEvidence', 'referenceReports'] as StoreKind[]) {
			this.storeFor(kind).setMaxConcurrentFiles(this.settings.maxConcurrentIndexing);
		}
	}

	private folderFor(kind: StoreKind): string {
		if (kind === 'standards') return this.settings.standardsFolder;
		if (kind === 'evidence') return this.settings.evidenceFolder;
		if (kind === 'interviewEvidence') return this.settings.interviewEvidenceFolder;
		if (kind === 'referenceReports') return this.settings.referenceReportsFolder;
		return this.settings.writtenControlsFolder;
	}

	private labelFor(kind: StoreKind): string {
		if (kind === 'standards') return 'Standards';
		if (kind === 'evidence') return 'Evidence';
		if (kind === 'interviewEvidence') return 'Interview evidence';
		if (kind === 'referenceReports') return 'Reference reports';
		return 'Written controls';
	}

	/**
	 * Runs indexing for the given store. `onProgress`, if given, is called in addition to the
	 * usual cancellable Notice — used by AuditorView to render live progress inline in the view.
	 */
	async runIndexing(
		kind: StoreKind,
		onProgress?: (done: number, total: number, label: string) => void,
		onActiveFilesChange?: (activePaths: string[]) => void,
	): Promise<IndexSummary | null> {
		const store = this.storeFor(kind);
		const label = this.labelFor(kind);
		if (store.isIndexing) {
			new Notice(`Auditor: ${label} indexing already in progress.`);
			return null;
		}
		log('runIndexing: starting', { kind, folder: this.folderFor(kind) });
		this.rateLimiter.reset();
		const notice = new Notice(
			`Auditor: indexing ${label}… 0% (click to cancel)`,
			0,
		);
		// `messageEl` needs Obsidian 1.8.7+; this plugin's minAppVersion is 1.7.2, so we
		// stick with the older (deprecated but still functional) `noticeEl`.
		// eslint-disable-next-line @typescript-eslint/no-deprecated
		notice.noticeEl.addClass('auditor-cancellable-notice');
		// eslint-disable-next-line @typescript-eslint/no-deprecated
		notice.noticeEl.addEventListener('click', () => {
			store.cancelIndexing();
		});
		try {
			const summary = await store.indexFolder(
				this.app.vault,
				this.folderFor(kind),
				(done, total, indexLabel) => {
					const pct =
						total > 0 ? Math.round((done / total) * 100) : 0;
					const suffix =
						indexLabel === 'Cancelled' ? '' : ' (click to cancel)';
					notice.setMessage(
						`Auditor: ${label} — (${done}/${total} — ${pct}%)${suffix}`,
					);
					onProgress?.(done, total, indexLabel);
				},
				(activePaths) => { onActiveFilesChange?.(activePaths); },
			);
			notice.setMessage(
				summary.cancelled
					? `Auditor: ${label} indexing cancelled.`
					: `Auditor: ${label} indexing complete!`,
			);
			window.setTimeout(() => notice.hide(), 3000);
			this.fileExplorerDecorator.scheduleRefresh();
			return summary;
		} catch (e) {
			notice.hide();
			console.error('[Auditor] runIndexing failed', e);
			new Notice(`Auditor: ${label} indexing failed — ${String(e)}`);
			return null;
		}
	}

	async activateAuditorView(): Promise<AuditorView | null> {
		const leaves = this.app.workspace.getLeavesOfType(AUDITOR_VIEW_TYPE);
		const existing = leaves[0];
		if (existing) {
			void this.app.workspace.revealLeaf(existing);
			return existing.view instanceof AuditorView ? existing.view : null;
		}
		const leaf = this.app.workspace.getLeaf('tab');
		await leaf.setViewState({ type: AUDITOR_VIEW_TYPE, active: true });
		void this.app.workspace.revealLeaf(leaf);
		return leaf.view instanceof AuditorView ? leaf.view : null;
	}

	/** Opens (or reveals) the agent chat in the right sidebar. */
	async activateChatView(): Promise<void> {
		const existing = this.app.workspace.getLeavesOfType(AGENT_CHAT_VIEW_TYPE)[0];
		if (existing) {
			void this.app.workspace.revealLeaf(existing);
			return;
		}
		const leaf = this.app.workspace.getRightLeaf(false);
		if (!leaf) return;
		await leaf.setViewState({ type: AGENT_CHAT_VIEW_TYPE, active: true });
		void this.app.workspace.revealLeaf(leaf);
	}

	/** Opens (or reveals) the swarm coordinator's chat in the right sidebar — the swarm's conversational entry point, replacing the old one-shot launch modal. */
	async activateCoordinatorView(): Promise<void> {
		const existing = this.app.workspace.getLeavesOfType(COORDINATOR_VIEW_TYPE)[0];
		if (existing) {
			void this.app.workspace.revealLeaf(existing);
			return;
		}
		const leaf = this.app.workspace.getRightLeaf(false);
		if (!leaf) return;
		await leaf.setViewState({ type: COORDINATOR_VIEW_TYPE, active: true });
		void this.app.workspace.revealLeaf(leaf);
	}

	/** Opens (or reveals) the swarm's live graph as a main-area tab. */
	async activateSwarmGraphView(): Promise<void> {
		const existing = this.app.workspace.getLeavesOfType(SWARM_GRAPH_VIEW_TYPE)[0];
		if (existing) {
			void this.app.workspace.revealLeaf(existing);
			return;
		}
		const leaf = this.app.workspace.getLeaf('tab');
		await leaf.setViewState({ type: SWARM_GRAPH_VIEW_TYPE, active: true });
		void this.app.workspace.revealLeaf(leaf);
	}

	/** Opens (or reveals) the swarm outbox in the right sidebar. */
	async activateSwarmOutboxView(): Promise<void> {
		const existing = this.app.workspace.getLeavesOfType(SWARM_OUTBOX_VIEW_TYPE)[0];
		if (existing) {
			void this.app.workspace.revealLeaf(existing);
			return;
		}
		const leaf = this.app.workspace.getRightLeaf(false);
		if (!leaf) return;
		await leaf.setViewState({ type: SWARM_OUTBOX_VIEW_TYPE, active: true });
		void this.app.workspace.revealLeaf(leaf);
	}

	async activateControlsView(): Promise<void> {
		const leaves = this.app.workspace.getLeavesOfType(CONTROLS_VIEW_TYPE);
		const existing = leaves[0];
		if (existing) {
			void this.app.workspace.revealLeaf(existing);
			return;
		}
		const leaf = this.app.workspace.getLeaf('tab');
		await leaf.setViewState({ type: CONTROLS_VIEW_TYPE, active: true });
		void this.app.workspace.revealLeaf(leaf);
	}

	async activateReviewerView(): Promise<void> {
		const existing = this.app.workspace.getLeavesOfType(REVIEWER_VIEW_TYPE)[0];
		if (existing) {
			void this.app.workspace.revealLeaf(existing);
			return;
		}
		const leaf = this.app.workspace.getLeaf('tab');
		await leaf.setViewState({ type: REVIEWER_VIEW_TYPE, active: true });
		void this.app.workspace.revealLeaf(leaf);
	}

	async activateControlsDashboardView(): Promise<void> {
		const existing = this.app.workspace.getLeavesOfType(CONTROLS_DASHBOARD_VIEW_TYPE)[0];
		if (existing) {
			void this.app.workspace.revealLeaf(existing);
			return;
		}
		const leaf = this.app.workspace.getLeaf('tab');
		await leaf.setViewState({ type: CONTROLS_DASHBOARD_VIEW_TYPE, active: true });
		void this.app.workspace.revealLeaf(leaf);
	}

	/** Opens (or reuses) the control-detail view in the right sidebar and points it at the given control. */
	async openControlDetail(file: TFile, record: ControlRecord): Promise<void> {
		const leaves = this.app.workspace.getLeavesOfType(CONTROL_DETAIL_VIEW_TYPE);
		let leaf = leaves[0];
		if (!leaf) {
			const rightLeaf = this.app.workspace.getRightLeaf(false);
			if (!rightLeaf) return;
			leaf = rightLeaf;
			await leaf.setViewState({ type: CONTROL_DETAIL_VIEW_TYPE, active: true });
		}
		void this.app.workspace.revealLeaf(leaf);
		if (leaf.view instanceof ControlDetailView) await leaf.view.setControl(file, record);
	}

	/** Opens (or reuses) the session-plan view as a main-area tab and points it at the given session. */
	async openSessionPlan(session: string): Promise<void> {
		const leaves = this.app.workspace.getLeavesOfType(SESSION_PLAN_VIEW_TYPE);
		let leaf = leaves[0];
		if (!leaf) {
			leaf = this.app.workspace.getLeaf('tab');
			await leaf.setViewState({ type: SESSION_PLAN_VIEW_TYPE, active: true });
		}
		void this.app.workspace.revealLeaf(leaf);
		if (leaf.view instanceof SessionPlanView) await leaf.view.setSession(session);
	}

	/** Opens (or reuses) the Rapid Fire view as a main-area tab and points it at the given batch — same "push state after activating" pattern as `openControlDetail`/`openSessionPlan`. */
	async openRapidFire(batchId: string): Promise<void> {
		const leaves = this.app.workspace.getLeavesOfType(RAPID_FIRE_VIEW_TYPE);
		let leaf = leaves[0];
		if (!leaf) {
			leaf = this.app.workspace.getLeaf('tab');
			await leaf.setViewState({ type: RAPID_FIRE_VIEW_TYPE, active: true });
		}
		void this.app.workspace.revealLeaf(leaf);
		if (leaf.view instanceof RapidFireView) await leaf.view.setBatch(batchId);
	}

	/** Reloads open session-plan views showing `session` (unless they hold unsaved edits) — called after the agent saved changes to it. */
	refreshSessionPlanViews(session: string): void {
		for (const leaf of this.app.workspace.getLeavesOfType(SESSION_PLAN_VIEW_TYPE)) {
			if (leaf.view instanceof SessionPlanView) void leaf.view.reloadIfShowing(session);
		}
	}

	/** Reloads every open Controls view (there's normally at most one) — called after a save from the control-detail view, since that save doesn't go through the Controls view's own UI. */
	refreshControlsViews(): void {
		for (const leaf of this.app.workspace.getLeavesOfType(CONTROLS_VIEW_TYPE)) {
			if (leaf.view instanceof ControlsView) void leaf.view.refresh();
		}
	}

	/**
	 * Spot-indexes exactly the given files in `kind`'s store, instead of `runIndexing`'s full-folder
	 * rescan — with a folder of thousands of controls, rescanning all of them for one edit is wasted
	 * work. Use this after saving one or a few notes; reserve `runIndexing` for when the user actually
	 * asks to re-index everything (the "Re-index …" buttons/commands). No "already indexing"
	 * guard/Notice: safe to run alongside a full re-index or another spot index.
	 */
	async spotIndexFiles(kind: StoreKind, files: TFile[]): Promise<void> {
		if (files.length === 0) return;
		try {
			await this.storeFor(kind).indexFiles(this.app.vault, files);
			this.fileExplorerDecorator.scheduleRefresh();
		} catch (e) {
			console.error('[Auditor] spotIndexFiles failed', kind, e);
			new Notice(`Auditor: failed to index ${files.length === 1 ? files[0]!.basename : `${files.length} files`} — ${String(e)}`);
		}
	}

	/** Drops a stale path from `kind`'s index/manifest — used when a note is renamed, so the old path's entry doesn't linger until the next full re-index. */
	async spotRemoveFile(kind: StoreKind, path: string): Promise<void> {
		try {
			await this.storeFor(kind).removeFile(path);
		} catch (e) {
			console.error('[Auditor] spotRemoveFile failed', kind, path, e);
		}
	}

	/**
	 * Creates a new note in the written-controls folder, in the canonical control-record format,
	 * then spot-indexes just that file so the new control is immediately searchable. The note's
	 * filename is the audit template number (`record.number`).
	 */
	async saveControlNote(record: ControlRecord): Promise<void> {
		const folder = this.settings.writtenControlsFolder;
		const safeNumber = sanitizeFileTitle(record.number || 'Untitled control');
		const path = normalizePath(
			folder ? `${folder}/${safeNumber}.md` : `${safeNumber}.md`,
		);
		const content = buildControlNoteContent(record);
		const file = await this.app.vault.create(path, content);
		await this.app.workspace.getLeaf(false).openFile(file);
		void this.spotIndexFiles('writtenControls', [file]);
	}

	/**
	 * The path a control record's note would be written to, based on its number — same naming
	 * scheme `saveControlNote` uses. Exposed so the Excel link's sync-from-Excel direction can
	 * compute where to create a note for a sheet row with no matching control yet.
	 */
	controlNotePath(record: ControlRecord): string {
		const folder = this.settings.writtenControlsFolder;
		const safeNumber = sanitizeFileTitle(record.number || 'Untitled control');
		return normalizePath(folder ? `${folder}/${safeNumber}.md` : `${safeNumber}.md`);
	}

	/** The path a session's plan-reference note lives at — one note per session, named after it, holding just the ordered list of its EGs' IDs. */
	sessionPlanPath(session: string): string {
		const folder = this.settings.interviewSessionPlansFolder;
		const safeName = sanitizeSessionFileName(session);
		return normalizePath(folder ? `${folder}/${safeName}.md` : `${safeName}.md`);
	}

	/** Subfolder (under the session plans folder) that individual EG notes live in, one file per EG, named after its ID. */
	evidenceGoalsSubfolder(): string {
		const folder = this.settings.interviewSessionPlansFolder;
		return normalizePath(folder ? `${folder}/evidence-goals` : 'evidence-goals');
	}

	evidenceGoalFilePath(id: string): string {
		return normalizePath(`${this.evidenceGoalsSubfolder()}/${id}.md`);
	}

	/** Creates `path` and every missing parent segment along the way (`Vault.createFolder` isn't guaranteed to create intermediate directories on its own). */
	private async ensureFolder(path: string): Promise<void> {
		if (!path) return;
		const segments = path.split('/').filter(Boolean);
		let current = '';
		for (const segment of segments) {
			current = current ? `${current}/${segment}` : segment;
			if (!this.app.vault.getAbstractFileByPath(current)) {
				await this.app.vault.createFolder(current);
			}
		}
	}

	/** Loads a single EG note by ID, or null if it doesn't exist (e.g. the plan reference is stale). */
	async loadEvidenceGoal(id: string): Promise<EvidenceGoal | null> {
		const file = this.app.vault.getAbstractFileByPath(this.evidenceGoalFilePath(id));
		if (!(file instanceof TFile)) return null;
		const content = await this.app.vault.read(file);
		return parseEvidenceGoalFileContent(content, id);
	}

	/** Loads a session's plan: reads its ordered list of EG IDs and domain groups, then loads each EG note in order (skipping any whose note is missing). */
	async loadSessionPlan(session: string): Promise<InterviewSessionPlan> {
		const file = this.app.vault.getAbstractFileByPath(this.sessionPlanPath(session));
		if (!(file instanceof TFile)) return { session, evidenceGoals: [], groups: [] };
		const content = await this.app.vault.read(file);
		const { evidenceGoalIds, groups } = parseSessionPlanRefContent(content, session);
		const evidenceGoals: EvidenceGoal[] = [];
		for (const id of evidenceGoalIds) {
			const eg = await this.loadEvidenceGoal(id);
			if (eg) evidenceGoals.push(eg);
		}
		return { session, evidenceGoals, groups };
	}

	/**
	 * Writes a session plan back out: every EG in `plan.evidenceGoals` gets its own note
	 * created/updated, any EG note previously referenced by this session but no longer in
	 * `plan.evidenceGoals` is deleted, and the plan-reference note is rewritten with the current
	 * (possibly reordered) list of IDs.
	 */
	/**
	 * Returns the TFile it just wrote for the reference note, and one per evidence-goal note, so a
	 * caller that needs to re-check these exact notes afterward (a freshness check)
	 * can read them by direct TFile reference instead of re-resolving their paths — a just-created
	 * file's path can briefly lag Obsidian's own vault index right after `vault.create()` resolves,
	 * so a caller that has already been handed the real TFile shouldn't re-look-up its path at all.
	 */
	async saveSessionPlan(plan: InterviewSessionPlan): Promise<{ refFile: TFile; egFiles: Map<string, TFile> }> {
		const refPath = this.sessionPlanPath(plan.session);
		const existingRef = this.app.vault.getAbstractFileByPath(refPath);
		const previousIds = existingRef instanceof TFile
			? parseSessionPlanRefContent(await this.app.vault.read(existingRef), plan.session).evidenceGoalIds
			: [];

		// A group with no EGs left in it (all moved elsewhere/deleted) is just clutter — drop it.
		const groupIdsInUse = new Set(plan.evidenceGoals.map((eg) => eg.groupId).filter(Boolean));
		plan.groups = plan.groups.filter((g) => groupIdsInUse.has(g.id));

		await this.ensureFolder(normalizePath(this.settings.interviewSessionPlansFolder));
		await this.ensureFolder(this.evidenceGoalsSubfolder());

		const currentIds = new Set(plan.evidenceGoals.map((eg) => eg.id));
		for (const id of previousIds) {
			if (currentIds.has(id)) continue;
			const staleFile = this.app.vault.getAbstractFileByPath(this.evidenceGoalFilePath(id));
			if (staleFile instanceof TFile) await this.app.fileManager.trashFile(staleFile);
			void this.evidenceGoalIndex.remove(id);
		}

		const egFiles = new Map<string, TFile>();
		for (const eg of plan.evidenceGoals) {
			const path = this.evidenceGoalFilePath(eg.id);
			const content = buildEvidenceGoalFileContent(eg);
			const existing = this.app.vault.getAbstractFileByPath(path);
			if (existing instanceof TFile) {
				await this.app.vault.modify(existing, content);
				egFiles.set(eg.id, existing);
			} else {
				egFiles.set(eg.id, await this.app.vault.create(path, content));
			}
		}

		const refContent = buildSessionPlanRefContent(plan.session, plan.evidenceGoals.map((eg) => eg.id), plan.groups);
		let refFile: TFile;
		if (existingRef instanceof TFile) {
			await this.app.vault.modify(existingRef, refContent);
			refFile = existingRef;
		} else {
			refFile = await this.app.vault.create(refPath, refContent);
		}
		return { refFile, egFiles };
	}

	/**
	 * Evidence Results (ER) — the actual interview output (notes + pasted screenshots) captured
	 * against one EG during a session run — live entirely separately from the EG notes themselves,
	 * under their own subfolder, keyed only by the EG's ID. Nothing in the EG create/edit/save flow
	 * above ever touches this subfolder, so regenerating, editing, or deleting EGs can never overwrite
	 * or lose already-captured interview results.
	 */
	private evidenceResultsSubfolder(): string {
		const folder = this.settings.interviewSessionPlansFolder;
		return normalizePath(folder ? `${folder}/evidence-results` : 'evidence-results');
	}

	private evidenceResultFilePath(evidenceGoalId: string): string {
		return normalizePath(`${this.evidenceResultsSubfolder()}/${evidenceGoalId}.md`);
	}

	private evidenceResultAttachmentsFolder(evidenceGoalId: string): string {
		return normalizePath(`${this.evidenceResultsSubfolder()}/attachments/${evidenceGoalId}`);
	}

	async loadEvidenceResult(evidenceGoalId: string): Promise<EvidenceResult> {
		const file = this.app.vault.getAbstractFileByPath(this.evidenceResultFilePath(evidenceGoalId));
		if (!(file instanceof TFile)) return emptyEvidenceResult(evidenceGoalId);
		const content = await this.app.vault.read(file);
		return parseEvidenceResultContent(content, evidenceGoalId);
	}

	async saveEvidenceResult(result: EvidenceResult): Promise<void> {
		await this.ensureFolder(this.evidenceResultsSubfolder());
		const path = this.evidenceResultFilePath(result.evidenceGoalId);
		const content = buildEvidenceResultContent(result);
		const existing = this.app.vault.getAbstractFileByPath(path);
		if (existing instanceof TFile) await this.app.vault.modify(existing, content);
		else await this.app.vault.create(path, content);
	}

	/** Saves a pasted screenshot as a real vault attachment (under the ER's own attachments subfolder, so filenames never collide across EGs) and returns the created file. */
	async saveEvidenceScreenshot(evidenceGoalId: string, data: ArrayBuffer, extension: string): Promise<TFile> {
		const folder = this.evidenceResultAttachmentsFolder(evidenceGoalId);
		await this.ensureFolder(folder);
		const filename = `screenshot-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.${extension}`;
		const path = normalizePath(`${folder}/${filename}`);
		return this.app.vault.createBinary(path, data);
	}

	/** Saves an exported PDF/Word document into `settings.exportsFolder` (vault root if unset), deriving a filename from `title` and adding a numeric suffix on collision instead of overwriting. */
	async saveExportFile(title: string, extension: string, data: ArrayBuffer): Promise<TFile> {
		const folder = this.settings.exportsFolder;
		await this.ensureFolder(normalizePath(folder));
		const base = sanitizeFileTitle(title || 'Export');
		let safeName = base;
		let suffix = 1;
		let path = normalizePath(folder ? `${folder}/${safeName}.${extension}` : `${safeName}.${extension}`);
		while (this.app.vault.getAbstractFileByPath(path)) {
			safeName = `${base}-${++suffix}`;
			path = normalizePath(folder ? `${folder}/${safeName}.${extension}` : `${safeName}.${extension}`);
		}
		return this.app.vault.createBinary(path, data);
	}

	/** Full re-sync of the evidence-goal index against every EG note currently in the vault. */
	async reindexEvidenceGoals(): Promise<void> {
		const notice = new Notice('Auditor: indexing evidence goals…', 0);
		try {
			await this.evidenceGoalIndex.rebuildAll(this.app.vault, this.evidenceGoalsSubfolder());
			notice.setMessage('Auditor: evidence goals indexed.');
			window.setTimeout(() => notice.hide(), 3000);
		} catch (e) {
			notice.hide();
			console.error('[Auditor] reindexEvidenceGoals failed', e);
			new Notice(`Auditor: evidence-goal indexing failed — ${String(e)}`);
		}
	}

	async loadSettings() {
		this.settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			(await this.loadData()) as Partial<AuditorSettings>,
		);
	}

	async saveSettings() {
		await this.persistLock.run(() => this.saveData(this.settings));
	}

	/** Dedicated local file the agent swarm's/chat's durable memory (`AgentMemoryStore`) persists to, separate from `data.json` so it survives independently of the rest of settings and stays easy to inspect/back up on its own. */
	private agentMemoryFilePath(): string {
		return `${this.getPluginDataFolder()}/agent-memory.json`;
	}

	/**
	 * Loads `agent-memory.json` into `settings.agentMemory`, if it exists — called once at startup,
	 * before anything constructs an `AgentMemoryStore`. The file (once written) is the authoritative
	 * copy; a missing or corrupted file just means memory starts empty rather than blocking startup.
	 */
	async loadAgentMemoryFile(): Promise<void> {
		try {
			const raw = await fs.readFile(this.agentMemoryFilePath(), 'utf8');
			const items = JSON.parse(raw) as AgentMemoryItem[];
			// Legacy: readers used to persist full document text here as `topicDocumentMap` items (hundreds of KB,
			// rewritten on every save, never invalidated). They now use the in-memory research cache, so drop them.
			if (Array.isArray(items)) this.settings.agentMemory = items.filter((m) => m.category !== 'topicDocumentMap');
		} catch {
			// No file yet (first run) or it's corrupted — start with whatever loadSettings already gave us.
		}
	}

	/** Mirrors `settings.agentMemory` to its dedicated local file — called by `AgentMemoryStore` after every write (remember/clear), so memory survives independently of a `data.json` save. */
	async saveAgentMemoryFile(): Promise<void> {
		await this.persistLock.run(async () => {
			try {
				await fs.mkdir(this.getPluginDataFolder(), { recursive: true });
				// Serialized at write time, not call time, so the file always ends up with the latest state from every agent.
				await fs.writeFile(this.agentMemoryFilePath(), JSON.stringify(this.settings.agentMemory, null, 2), 'utf8');
			} catch (e) {
				console.error('[Auditor] failed to persist agent-memory.json', e);
			}
		});
	}
}
