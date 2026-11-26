import { App, Modal } from 'obsidian';
import type { ConflictDecision, SyncConflict } from './excelLink';

const SAMPLE_CHARS = 280;

const fmtDate = (ms: number | string | null | undefined): string => {
	if (ms === null || ms === undefined || ms === '') return '—';
	const d = new Date(ms);
	return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
};

const sample = (text: string): string => (text.length > SAMPLE_CHARS ? `${text.slice(0, SAMPLE_CHARS)}…` : text) || '(empty)';

/**
 * Lists every control whose note AND spreadsheet row were edited since the last sync (or that were
 * never synced and differ) — what neither side can safely overwrite. Per control: number, a sample of
 * what differs on each side, the relevant dates, why it is a conflict, and a Mine / Theirs choice.
 * Anything left undecided is simply not touched.
 */
class ExcelConflictModal extends Modal {
	private decisions = new Map<string, ConflictDecision>();
	private done = false;

	constructor(
		app: App,
		private conflicts: SyncConflict[],
		private summary: { autoImports: number; keptMine: number; sheetFileModified: number },
		private onDone: (decisions: Map<string, ConflictDecision> | null) => void,
	) {
		super(app);
		this.setTitle(`Resolve ${conflicts.length} sync conflict${conflicts.length === 1 ? '' : 's'}`);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.addClass('auditor-excel-conflicts');
		contentEl.createEl('p', {
			text: `These controls changed on both sides since they were last synced, so neither version can be assumed newer. ${this.summary.autoImports} other control(s) can be imported safely` +
				`${this.summary.keptMine > 0 ? ` and ${this.summary.keptMine} newer note(s) are kept as they are` : ''}. Controls you leave undecided are not touched.`,
			cls: 'auditor-field-description',
		});

		const bulk = contentEl.createDiv('auditor-research-actions');
		const allMine = bulk.createEl('button', { text: 'Keep all mine' });
		const allTheirs = bulk.createEl('button', { text: 'Take all theirs' });

		const list = contentEl.createDiv('auditor-excel-conflict-list');
		const syncers: (() => void)[] = [];
		for (const c of this.conflicts) {
			const card = list.createDiv('auditor-excel-conflict');
			const head = card.createDiv('auditor-excel-conflict-head');
			head.createSpan({ text: c.number, cls: 'auditor-excel-conflict-number' });
			const choice = head.createDiv('auditor-excel-conflict-choice');
			const mineBtn = choice.createEl('button', { text: 'Take mine' });
			const theirsBtn = choice.createEl('button', { text: 'Take theirs' });

			card.createDiv({ text: c.reason, cls: 'auditor-excel-conflict-reason' });
			card.createDiv({
				text: `Note edited: ${fmtDate(c.localModified)} · Spreadsheet file modified: ${fmtDate(this.summary.sheetFileModified)} · Last synced: ${fmtDate(c.lastSyncedAt)}`,
				cls: 'auditor-field-description',
			});

			if (c.diffs.length === 0) card.createDiv({ text: 'Content differs only in formatting.', cls: 'auditor-field-description' });
			for (const d of c.diffs) {
				const row = card.createDiv('auditor-excel-conflict-diff');
				row.createDiv({ text: d.label, cls: 'auditor-excel-conflict-field' });
				const cols = row.createDiv('auditor-excel-conflict-cols');
				const mine = cols.createDiv('auditor-excel-conflict-col');
				mine.createDiv({ text: 'Mine (Obsidian)', cls: 'auditor-excel-conflict-colhead' });
				mine.createDiv({ text: sample(d.mine), cls: 'auditor-excel-conflict-sample' });
				const theirs = cols.createDiv('auditor-excel-conflict-col');
				theirs.createDiv({ text: 'Theirs (spreadsheet)', cls: 'auditor-excel-conflict-colhead' });
				theirs.createDiv({ text: sample(d.theirs), cls: 'auditor-excel-conflict-sample' });
			}

			const sync = () => {
				const d = this.decisions.get(c.number);
				mineBtn.toggleClass('mod-cta', d === 'mine');
				theirsBtn.toggleClass('mod-cta', d === 'theirs');
			};
			syncers.push(sync);
			const pick = (d: ConflictDecision) => { this.decisions.set(c.number, d); sync(); };
			mineBtn.addEventListener('click', () => pick('mine'));
			theirsBtn.addEventListener('click', () => pick('theirs'));
		}
		const setAll = (d: ConflictDecision) => { for (const c of this.conflicts) this.decisions.set(c.number, d); syncers.forEach((f) => f()); };
		allMine.addEventListener('click', () => setAll('mine'));
		allTheirs.addEventListener('click', () => setAll('theirs'));

		const actions = contentEl.createDiv('auditor-research-actions');
		actions.createEl('button', { text: 'Cancel sync' }).addEventListener('click', () => { this.finish(null); });
		actions.createEl('button', { text: 'Apply sync', cls: 'mod-cta' }).addEventListener('click', () => { this.finish(this.decisions); });
	}

	private finish(result: Map<string, ConflictDecision> | null): void {
		this.done = true;
		this.onDone(result);
		this.close();
	}

	onClose(): void {
		this.contentEl.empty();
		if (!this.done) this.onDone(null);
	}
}

/** Resolves to the user's per-control decisions, or null if they cancelled the whole sync. */
export function resolveSyncConflicts(
	app: App,
	conflicts: SyncConflict[],
	summary: { autoImports: number; keptMine: number; sheetFileModified: number },
): Promise<Map<string, ConflictDecision> | null> {
	return new Promise((resolve) => { new ExcelConflictModal(app, conflicts, summary, resolve).open(); });
}
