import { Notice, TFile, setIcon } from 'obsidian';
import type AuditorPlugin from './main';
import type { ControlRecord } from './controlNote';
import type { DraftStage } from './agent/draftQueue';

export type ControlEntry = { file: TFile; record: ControlRecord };

export function ratingClass(rating: string): string {
	if (rating === 'NC') return 'auditor-rating-nc';
	if (rating === 'C*') return 'auditor-rating-cstar';
	if (rating === 'C') return 'auditor-rating-c';
	if (rating === '-') return 'auditor-rating-na';
	return 'auditor-rating-none';
}

/** Conclusion state for the "ready" chips: empty (nothing written), draft (written but not marked ready), or ready (explicitly marked). */
export function readinessState(conclusion: string, ready: boolean): 'empty' | 'draft' | 'ready' {
	if (ready) return 'ready';
	return conclusion.trim() ? 'draft' : 'empty';
}

export const READINESS_LABELS: Record<ReturnType<typeof readinessState>, string> = {
	empty: 'Empty',
	draft: 'Draft',
	ready: 'Ready',
};

const STAGE_NAME: Record<DraftStage, string> = { stage1: 'Stage 1', stage2: 'Stage 2' };

/** Selection lives on the view (not here) so it survives filter changes and list re-renders. */
export interface ListSelection {
	selected: Set<string>;
	/** Control number of the last plain/ctrl click — the fixed end of a shift-click range. */
	anchor: string | null;
}

/**
 * The Controls view's compact list mode: one row per control with a clear Stage 1 / Stage 2 status
 * (empty / draft / ready + rating) so gaps are visible at a glance, and click / shift-click /
 * ctrl-click multi-selection feeding the drafting queue in bulk — instead of toggling "add to queue"
 * on each card while scrolling.
 *
 * @param registerSync receives a closure per queue-status cell, re-run whenever the draft queue changes elsewhere.
 */
export function renderControlsList(
	parent: HTMLElement,
	entries: ControlEntry[],
	plugin: AuditorPlugin,
	selection: ListSelection,
	registerSync: (sync: () => void) => void,
	openControl: (entry: ControlEntry) => void,
): void {
	const wrap = parent.createDiv('auditor-controls-list');
	const orderedNumbers = entries.map((e) => e.record.number);

	// ─── Action bar ─────────────────────────────────────────────────────
	const bar = wrap.createDiv('auditor-controls-list-bar');
	const selectAll = bar.createEl('input', { type: 'checkbox', attr: { 'aria-label': 'Select all shown' } });
	const countEl = bar.createSpan({ cls: 'auditor-controls-list-count' });
	const skipLabel = bar.createEl('label', { cls: 'auditor-checkbox-label' });
	const skipBox = skipLabel.createEl('input', { type: 'checkbox' });
	skipLabel.createSpan({ text: 'Skip stages that already have a conclusion' });
	const stage1Btn = bar.createEl('button', { text: 'Queue stage 1' });
	const stage2Btn = bar.createEl('button', { text: 'Queue stage 2' });
	const bothBtn = bar.createEl('button', { text: 'Queue both', cls: 'mod-cta' });
	const clearBtn = bar.createEl('button', { text: 'Clear selection' });
	bar.createSpan({ text: 'Click to select · Shift-click for a range · Ctrl/Cmd-click to add', cls: 'auditor-field-description auditor-controls-list-hint' });

	// ─── Header ─────────────────────────────────────────────────────────
	const head = wrap.createDiv('auditor-controls-list-row auditor-controls-list-head');
	for (const t of ['', 'Control', 'Topic', 'Session', 'Stage 1 (ToD)', 'Stage 2 (ToE)', 'Queued', '']) head.createSpan({ text: t });

	const rowEls = new Map<string, HTMLElement>();

	const refreshSelectionUi = () => {
		for (const [number, el] of rowEls) {
			const on = selection.selected.has(number);
			el.toggleClass('is-selected', on);
			(el.querySelector('input[type=checkbox]') as HTMLInputElement | null)?.toggleAttribute('checked', on);
			const box = el.querySelector('input[type=checkbox]') as HTMLInputElement | null;
			if (box) box.checked = on;
		}
		const n = orderedNumbers.filter((x) => selection.selected.has(x)).length;
		countEl.setText(`${n} selected`);
		for (const b of [stage1Btn, stage2Btn, bothBtn, clearBtn]) b.disabled = n === 0;
		selectAll.checked = n > 0 && n === orderedNumbers.length;
		selectAll.indeterminate = n > 0 && n < orderedNumbers.length;
	};

	const select = (number: string, evt: MouseEvent | KeyboardEvent) => {
		const shift = evt.shiftKey;
		const additive = evt.ctrlKey || evt.metaKey;
		if (shift && selection.anchor && orderedNumbers.includes(selection.anchor)) {
			const a = orderedNumbers.indexOf(selection.anchor);
			const b = orderedNumbers.indexOf(number);
			const [from, to] = a < b ? [a, b] : [b, a];
			if (!additive) selection.selected.clear();
			for (let i = from; i <= to; i++) selection.selected.add(orderedNumbers[i]!);
		} else if (additive) {
			if (selection.selected.has(number)) selection.selected.delete(number);
			else selection.selected.add(number);
			selection.anchor = number;
		} else {
			// Plain click on the only-selected row clears it; otherwise it becomes the sole selection.
			if (selection.selected.size === 1 && selection.selected.has(number)) selection.selected.clear();
			else { selection.selected.clear(); selection.selected.add(number); }
			selection.anchor = number;
		}
		refreshSelectionUi();
	};

	// ─── Rows ───────────────────────────────────────────────────────────
	for (const entry of entries) {
		const r = entry.record;
		const row = wrap.createDiv('auditor-controls-list-row');
		rowEls.set(r.number, row);

		const box = row.createEl('input', { type: 'checkbox' });
		// The checkbox toggles like ctrl-click (so several can be ticked without modifier keys); shift still extends a range.
		box.addEventListener('click', (e) => {
			e.stopPropagation();
			if (e.shiftKey) { select(r.number, e); return; }
			if (selection.selected.has(r.number)) selection.selected.delete(r.number); else selection.selected.add(r.number);
			selection.anchor = r.number;
			refreshSelectionUi();
		});
		row.createSpan({ text: r.number || '(no number)', cls: 'auditor-controls-list-number' });
		const topic = row.createSpan({ text: r.topic || r.control, cls: 'auditor-controls-list-topic' });
		topic.setAttr('aria-label', r.control);
		row.createSpan({ text: r.session || '—' });

		const stageCell = (conclusion: string, ready: boolean, rating: string) => {
			const cell = row.createSpan('auditor-controls-list-stage');
			const state = readinessState(conclusion, ready);
			cell.createSpan({ text: READINESS_LABELS[state], cls: `auditor-rating-badge auditor-readiness-${state}` });
			cell.createSpan({ text: rating || '—', cls: `auditor-rating-badge ${ratingClass(rating)}` });
		};
		stageCell(r.todConclusion, r.todReady, r.todRating);
		stageCell(r.toeConclusion, r.toeReady, r.toeRating);

		const queuedCell = row.createSpan('auditor-controls-list-queued');
		registerSync(() => {
			queuedCell.empty();
			for (const stage of ['stage1', 'stage2'] as const) {
				if (plugin.draftQueue.has(r.number, stage)) queuedCell.createSpan({ text: stage === 'stage1' ? 'S1' : 'S2', cls: 'auditor-rating-badge auditor-readiness-draft' });
			}
		});

		const edit = row.createEl('button', { text: 'Edit', cls: 'clickable-icon' });
		edit.addEventListener('click', (e) => { e.stopPropagation(); openControl(entry); });

		// Shift-click would otherwise start a native text selection across the rows.
		row.addEventListener('mousedown', (e) => { if (e.shiftKey) e.preventDefault(); });
		row.addEventListener('click', (e) => select(r.number, e));
	}

	// ─── Bar actions ────────────────────────────────────────────────────
	const queueSelected = (stages: DraftStage[]) => {
		let added = 0;
		let skipped = 0;
		for (const entry of entries) {
			if (!selection.selected.has(entry.record.number)) continue;
			const r = entry.record;
			for (const stage of stages) {
				const hasConclusion = (stage === 'stage1' ? r.todConclusion : r.toeConclusion).trim() !== '';
				if (skipBox.checked && hasConclusion) { skipped++; continue; }
				if (plugin.draftQueue.has(r.number, stage)) continue;
				plugin.draftQueue.add(r.number, r.topic || r.control, stage);
				added++;
			}
		}
		const label = stages.length === 2 ? 'stage 1 + 2' : STAGE_NAME[stages[0]!].toLowerCase();
		new Notice(`Added ${added} item(s) (${label}) to the drafting queue${skipped > 0 ? `; skipped ${skipped} that already have a conclusion` : ''}.`);
	};
	stage1Btn.addEventListener('click', () => queueSelected(['stage1']));
	stage2Btn.addEventListener('click', () => queueSelected(['stage2']));
	bothBtn.addEventListener('click', () => queueSelected(['stage1', 'stage2']));
	clearBtn.addEventListener('click', () => { selection.selected.clear(); selection.anchor = null; refreshSelectionUi(); });
	selectAll.addEventListener('change', () => {
		if (selectAll.checked) for (const n of orderedNumbers) selection.selected.add(n);
		else for (const n of orderedNumbers) selection.selected.delete(n);
		refreshSelectionUi();
	});

	refreshSelectionUi();
}
