import XlsxPopulate, { type Cell, type Sheet } from 'xlsx-populate';
import { TFile } from 'obsidian';
import type AuditorPlugin from './main';
import { ControlStore } from './agent/controlStore';
import {
	CONTROL_FIELD_KEYS,
	CONTROL_FIELD_LABELS,
	buildControlNoteContent,
	parseControlNoteContent,
	emptyControlRecord,
	type ControlFieldKey,
	type ControlRecord,
} from './controlNote';
import type { ExcelLinkConfig, ExcelSyncRecord } from './settings';
import { enforceSectionSpacing, normalizeRating, sanitizeForExcel } from './excelText';
import { canonicalFields, classify, fieldsKeyFor, hashFields, mappedFields, type SheetFields } from './excelSyncState';
import { readWorkbookPreview, readWorkbookRows } from './controlImport';

export function isExcelLinkConfigured(config: ExcelLinkConfig): boolean {
	return config.filePath.trim() !== '' && config.sheetName.trim() !== '' && config.headerRowNumber > 0 && config.keyColumn > 0;
}

/** `Cell.value()` can return a `RichText` instance (any cell already holding rich text, or one this plugin wrote); `String(richText)` would stringify to the useless "[object Object]", so its own `.text()` is used instead. */
function cellValueToString(value: string | number | boolean | Date | InstanceType<typeof XlsxPopulate.RichText> | null | undefined): string {
	if (value === undefined || value === null) return '';
	if (value instanceof XlsxPopulate.RichText) return value.text();
	return String(value);
}

function excelFile(plugin: AuditorPlugin, config: ExcelLinkConfig): TFile {
	const file = plugin.app.vault.getAbstractFileByPath(config.filePath);
	if (!(file instanceof TFile)) throw new Error(`Linked spreadsheet "${config.filePath}" was not found in the vault.`);
	return file;
}

function lastUsedRow(sheet: Sheet): number {
	const used = sheet.usedRange();
	return used ? used.endCell().rowNumber() : 0;
}

/** Style keys carried from the cell's existing (pre-rich-text) formatting into every rich-text run — without this, a run with no style of its own renders in Excel's default font/size rather than whatever font/size/color the template's cell actually had, since run-level formatting (not the cell's) governs how rich text displays. */
const CARRIED_FONT_STYLES = ['fontFamily', 'fontSize', 'fontColor', 'italic', 'underline', 'strikethrough', 'bold'] as const;

function readCellFontStyle(cell: Cell): Record<string, unknown> {
	const style = cell.style([...CARRIED_FONT_STYLES]);
	const present: Record<string, unknown> = {};
	for (const key of CARRIED_FONT_STYLES) {
		if (style[key] !== undefined && style[key] !== null) present[key] = style[key];
	}
	return present;
}

/**
 * Builds a rich-text cell value with each section title bolded, or a plain string when there are no
 * recognized titles to bold (so a field with no section structure isn't wrapped in rich text for no
 * reason). `baseFontStyle` (the cell's own current font/size/etc., read before this overwrites its
 * value) is applied to every run so nothing but the enforced bolding/spacing actually changes —
 * title runs get it plus `bold: true`; everything else gets it unchanged, original bold state
 * included.
 */
function buildConclusionCellValue(text: string, baseFontStyle: Record<string, unknown>): string | InstanceType<typeof XlsxPopulate.RichText> {
	const { finalText, boldRanges } = enforceSectionSpacing(sanitizeForExcel(text));
	if (boldRanges.length === 0) return finalText;
	const richText = new XlsxPopulate.RichText();
	let pos = 0;
	for (const [start, end] of boldRanges) {
		if (start > pos) richText.add(finalText.slice(pos, start), baseFontStyle);
		richText.add(finalText.slice(start, end), { ...baseFontStyle, bold: true });
		pos = end;
	}
	if (pos < finalText.length) richText.add(finalText.slice(pos), baseFontStyle);
	return richText;
}

/** The stored common ancestor for a control, if one exists AND was made under the current field mapping. */
function validRecord(plugin: AuditorPlugin, number: string): ExcelSyncRecord | undefined {
	const rec = plugin.settings.excelSyncRecords[number];
	return rec && rec.fieldsKey === fieldsKeyFor(plugin.settings.excelLink) ? rec : undefined;
}

export interface SyncToExcelResult {
	/** Control numbers whose sheet cells were actually written. */
	updated: number;
	/** Already identical on both sides — nothing written. */
	unchanged: number;
	/** Control numbers that exist in the vault but have no matching row in the sheet — never appended, per the Excel link's "lookup only" contract. */
	notInSheet: number;
	/** Controls NOT written because doing so would overwrite someone else's newer sheet edit — import first. */
	skipped: { number: string; reason: string }[];
}

/**
 * Writes the mapped fields of vault controls into the linked sheet, matched to a row purely by
 * control-number lookup against `keyColumn` — never inserting, reordering, or restyling rows. Only
 * the specific cells named in `config.mapping` ever have `.value()` called on them. Columns are
 * addressed purely by their persisted column NUMBER (see `ExcelLinkConfig`).
 *
 * Safe by construction: a control's cells are overwritten only when the sheet still holds what the
 * last sync left there (or was empty). If anyone changed them since, the control is SKIPPED and
 * reported — their edit is never silently destroyed. Each control actually written gets a fresh sync
 * record (date + content hash), the baseline the next import compares against.
 */
export async function syncToExcel(plugin: AuditorPlugin): Promise<SyncToExcelResult> {
	const config = plugin.settings.excelLink;
	if (!isExcelLinkConfigured(config)) throw new Error('No Excel link is configured yet.');

	const file = excelFile(plugin, config);
	const buffer = await plugin.app.vault.readBinary(file);
	const workbook = await XlsxPopulate.fromDataAsync(buffer);
	const sheet = workbook.sheet(config.sheetName);
	if (!sheet) throw new Error(`Sheet "${config.sheetName}" was not found in "${config.filePath}".`);

	const fields = mappedFields(config);
	const fieldsKey = fieldsKeyFor(config);
	const endRow = lastUsedRow(sheet);
	const rowByNumber = new Map<string, number>();
	for (let r = config.headerRowNumber + 1; r <= endRow; r++) {
		const key = cellValueToString(sheet.cell(r, config.keyColumn).value()).trim();
		if (key) rowByNumber.set(key, r);
	}

	const entries = await new ControlStore(plugin).listAll();
	const result: SyncToExcelResult = { updated: 0, unchanged: 0, notInSheet: 0, skipped: [] };
	const now = new Date().toISOString();
	let wrote = false;
	for (const entry of entries) {
		const record = entry.record;
		const number = record.number.trim();
		const rowNumber = rowByNumber.get(number);
		if (!rowNumber) { result.notInSheet++; continue; }

		const localCanon = canonicalFields(fields, record as unknown as Record<string, unknown>);
		const sheetRaw: SheetFields = {};
		for (const f of fields) sheetRaw[f] = cellValueToString(sheet.cell(rowNumber, config.mapping[f]!).value());
		const sheetCanon = canonicalFields(fields, sheetRaw);
		const localHash = await hashFields(fields, localCanon);
		const sheetHash = await hashFields(fields, sheetCanon);
		const rec = validRecord(plugin, number);

		if (localHash === sheetHash) {
			// Already identical — just make sure the baseline reflects it.
			if (rec?.hash !== localHash) plugin.settings.excelSyncRecords[number] = { hash: localHash, syncedAt: now, via: 'export', fieldsKey };
			result.unchanged++;
			continue;
		}
		const sheetIsEmpty = fields.every((f) => sheetCanon[f] === '');
		const safeToOverwrite = rec ? sheetHash === rec.hash || sheetHash === rec.ackSheetHash : sheetIsEmpty;
		if (!safeToOverwrite) {
			result.skipped.push({
				number,
				reason: !rec
					? 'The sheet already has different content and this control was never synced — import first.'
					: localHash === rec.hash
						? 'The spreadsheet was changed since the last sync — import first.'
						: 'Changed in both the note and the spreadsheet since the last sync — import and resolve first.',
			});
			continue;
		}

		for (const f of fields) {
			const cell = sheet.cell(rowNumber, config.mapping[f]!);
			const raw = String((record as unknown as Record<string, unknown>)[f] ?? '');
			cell.value(f === 'todConclusion' || f === 'toeConclusion' ? buildConclusionCellValue(raw, readCellFontStyle(cell)) : sanitizeForExcel(raw));
		}
		plugin.settings.excelSyncRecords[number] = { hash: localHash, syncedAt: now, via: 'export', fieldsKey };
		result.updated++;
		wrote = true;
	}

	if (wrote) {
		const out = await workbook.outputAsync({ type: 'arraybuffer' }) as ArrayBuffer;
		await plugin.app.vault.modifyBinary(file, out);
	}
	await plugin.saveSettings();
	return result;
}

export type ConflictDecision = 'mine' | 'theirs';

interface PlannedRow {
	number: string;
	existing: { file: TFile; record: ControlRecord } | undefined;
	/** Raw values read from the sheet row, for the mapped fields. */
	sheet: SheetFields;
	sheetHash: string;
	/** Hash of the note as planned — re-checked at apply time so an edit made while the dialog was open is never overwritten. */
	localHash: string | null;
}

export interface SyncConflict extends PlannedRow {
	reason: string;
	localModified: number | null;
	lastSyncedAt: string | undefined;
	diffs: { field: ControlFieldKey; label: string; mine: string; theirs: string }[];
}

export interface SyncPlan {
	/** Provably safe: the note is untouched since the last sync (or doesn't exist) and the sheet changed. */
	imports: (PlannedRow & { why: string })[];
	conflicts: SyncConflict[];
	/** Only the note changed — nothing to import; an export will push it. */
	keptMine: string[];
	unchanged: number;
	/** Both sides already hold identical content — only their baseline is refreshed. */
	converged: PlannedRow[];
	sheetFileModified: number;
}

async function readSheetRows(plugin: AuditorPlugin): Promise<{ rows: string[][]; colIndex: (n: number) => number; keyIndex: number; gateIndex: number | undefined; file: TFile }> {
	const config = plugin.settings.excelLink;
	if (!isExcelLinkConfigured(config)) throw new Error('No Excel link is configured yet.');
	const file = excelFile(plugin, config);
	// The header ROW is pinned to what was confirmed at configuration time rather than re-detected —
	// otherwise a sync could silently land on a different row than the one the user actually mapped.
	const rows = await readWorkbookRows(plugin.app.vault, file, config.sheetName, config.headerRowNumber);
	const preview = await readWorkbookPreview(plugin.app.vault, file, config.sheetName, config.headerRowNumber);
	// `rows[r][i]` is absolute column `preview.startColumn + i` — a defined Excel Table can anchor anywhere.
	const colIndex = (columnNumber: number): number => columnNumber - preview.startColumn;
	return { rows, colIndex, keyIndex: colIndex(config.keyColumn), gateIndex: config.gateColumn ? colIndex(config.gateColumn) : undefined, file };
}

/**
 * Decides, per control, what an import may do — WITHOUT writing anything. Uses the stored sync
 * records (see `excelSyncState.ts`): a control is only auto-imported when its note is provably
 * unchanged since the last sync; anything edited on both sides, or never synced and different, is
 * returned as a conflict for the user to settle.
 */
export async function planSyncFromExcel(plugin: AuditorPlugin): Promise<SyncPlan> {
	const config = plugin.settings.excelLink;
	const { rows, colIndex, keyIndex, gateIndex, file } = await readSheetRows(plugin);
	const fields = mappedFields(config);
	const byNumber = new Map((await new ControlStore(plugin).listAll()).map((e) => [e.record.number.trim(), e]));

	const plan: SyncPlan = { imports: [], conflicts: [], keptMine: [], unchanged: 0, converged: [], sheetFileModified: file.stat.mtime };
	for (const row of rows) {
		const number = (row[keyIndex] ?? '').trim();
		if (!number) continue;
		if (gateIndex !== undefined && !(row[gateIndex] ?? '').trim()) continue;

		const sheet: SheetFields = {};
		for (const f of fields) sheet[f] = row[colIndex(config.mapping[f]!)] ?? '';
		const existing = byNumber.get(number);
		const sheetCanon = canonicalFields(fields, sheet);
		const localCanon = existing ? canonicalFields(fields, existing.record as unknown as Record<string, unknown>) : null;
		const sheetHash = await hashFields(fields, sheetCanon);
		const localHash = localCanon ? await hashFields(fields, localCanon) : null;
		const planned: PlannedRow = { number, existing, sheet, sheetHash, localHash };
		const rec = validRecord(plugin, number);

		const verdict = classify(localHash, sheetHash, rec);
		if (verdict.kind === 'unchanged') plan.unchanged++;
		else if (verdict.kind === 'keep-mine') plan.keptMine.push(number);
		else if (verdict.kind === 'converged') plan.converged.push(planned);
		else if (verdict.kind === 'import') plan.imports.push({ ...planned, why: verdict.why });
		else {
			const diffs = fields
				.filter((f) => (localCanon?.[f] ?? '') !== sheetCanon[f])
				.map((f) => ({ field: f, label: CONTROL_FIELD_LABELS[f], mine: localCanon?.[f] ?? '', theirs: sheetCanon[f] ?? '' }));
			plan.conflicts.push({ ...planned, reason: verdict.why, localModified: existing?.file.stat.mtime ?? null, lastSyncedAt: rec?.syncedAt, diffs });
		}
	}
	return plan;
}

export interface SyncFromExcelResult {
	updated: number;
	created: number;
	failed: { number: string; error: string }[];
	keptMine: number;
	/** Conflicts left undecided — neither side was touched. */
	skippedConflicts: number;
}

/**
 * Applies a `SyncPlan`: auto-imports the safe rows, applies the user's per-control decision for each
 * conflict ("theirs" overwrites the note; "mine" leaves it and remembers that exact sheet version
 * was seen), refreshes baselines, and leaves anything undecided completely untouched. Fields NOT in
 * `config.mapping` (comments, audit guidance…) are never touched on an existing note.
 */
export async function applySyncFromExcel(plugin: AuditorPlugin, plan: SyncPlan, decisions: Map<string, ConflictDecision>): Promise<SyncFromExcelResult> {
	const config = plugin.settings.excelLink;
	const fields = mappedFields(config);
	const fieldsKey = fieldsKeyFor(config);
	const now = new Date().toISOString();
	const result: SyncFromExcelResult = { updated: 0, created: 0, failed: [], keptMine: 0, skippedConflicts: 0 };
	const touched: TFile[] = [];

	const writeFromSheet = async (row: PlannedRow, via: ExcelSyncRecord['via']): Promise<void> => {
		try {
			let base: ControlRecord;
			if (row.existing) {
				// Re-verify right before writing: the note may have been edited while the dialog was open.
				const fresh = parseControlNoteContent(await plugin.app.vault.read(row.existing.file), row.existing.file.basename);
				const freshHash = await hashFields(fields, canonicalFields(fields, fresh as unknown as Record<string, unknown>));
				if (freshHash !== row.localHash) throw new Error('The note changed while syncing — run the sync again.');
				base = { ...fresh, comments: [...fresh.comments] };
			} else {
				base = emptyControlRecord(row.number);
			}
			for (const field of fields) {
				const raw = row.sheet[field] ?? '';
				if (field === 'todRating' || field === 'toeRating') base[field] = normalizeRating(raw);
				else (base as unknown as Record<string, string>)[field] = raw;
			}
			if (row.existing) {
				await plugin.app.vault.modify(row.existing.file, buildControlNoteContent(base));
				touched.push(row.existing.file);
				result.updated++;
			} else {
				touched.push(await plugin.app.vault.create(plugin.controlNotePath(base), buildControlNoteContent(base)));
				result.created++;
			}
			plugin.settings.excelSyncRecords[row.number] = { hash: row.sheetHash, syncedAt: now, via, fieldsKey };
		} catch (e) {
			result.failed.push({ number: row.number, error: e instanceof Error ? e.message : String(e) });
		}
	};

	for (const row of plan.imports) await writeFromSheet(row, 'import');
	for (const row of plan.converged) plugin.settings.excelSyncRecords[row.number] = { hash: row.sheetHash, syncedAt: now, via: 'import', fieldsKey };
	for (const c of plan.conflicts) {
		const decision = decisions.get(c.number);
		if (decision === 'theirs') {
			await writeFromSheet(c, 'resolved');
		} else if (decision === 'mine') {
			const rec = validRecord(plugin, c.number);
			// With history, the baseline stays and only this sheet version is acknowledged; without any, the sheet version becomes the baseline so the note reads as "changed since" (mine newer).
			plugin.settings.excelSyncRecords[c.number] = rec
				? { ...rec, ackSheetHash: c.sheetHash }
				: { hash: c.sheetHash, syncedAt: now, via: 'resolved', fieldsKey, ackSheetHash: c.sheetHash };
			result.keptMine++;
		} else {
			result.skippedConflicts++;
		}
	}

	await plugin.saveSettings();
	if (touched.length > 0) {
		void plugin.spotIndexFiles('writtenControls', touched);
		plugin.refreshControlsViews();
	}
	result.keptMine += plan.keptMine.length;
	return result;
}
