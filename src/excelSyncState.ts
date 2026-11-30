import { CONTROL_FIELD_KEYS, type ControlFieldKey } from './controlNote';
import { enforceSectionSpacing, normalizeRating, sanitizeForExcel } from './excelText';
import type { ExcelLinkConfig, ExcelSyncRecord } from './settings';

/**
 * Three-way change detection for the Excel link.
 *
 * Every successful sync (either direction) stores, per control, the hash of the mapped fields'
 * content that the notes and the sheet AGREED on at that moment (`ExcelSyncRecord.hash`) plus when.
 * That is the common ancestor. Comparing today's note hash (L) and today's sheet hash (S) to it (B)
 * tells exactly who changed what since — no timestamps involved, so clock skew or a re-saved file
 * can never make an old version look newer:
 *
 *   L=B, S=B  nothing changed                       -> skip
 *   L=B, S≠B  only the sheet changed (theirs newer) -> safe to import
 *   L≠B, S=B  only the note changed (mine newer)    -> keep mine (an export will push it)
 *   L≠B, S≠B  both changed                          -> conflict, unless L=S (both converged)
 *   no record                                       -> safe only if L=S (or no local note); else conflict
 *
 * A conflict answered "keep mine" stores the sheet hash it was answered against
 * (`ackSheetHash`), so that exact sheet version is not asked about again — and an export is allowed
 * to overwrite it — until someone changes the sheet again.
 */

export type SheetFields = Partial<Record<ControlFieldKey, string>>;

/** The mapped fields in a fixed order — hashes and "fields key" signatures must not depend on object key order. */
export function mappedFields(config: ExcelLinkConfig): ControlFieldKey[] {
	return CONTROL_FIELD_KEYS.filter((f) => config.mapping[f]);
}

/** Which fields are mapped; a record made under a different mapping is not comparable and is ignored. */
export const fieldsKeyFor = (config: ExcelLinkConfig): string => mappedFields(config).join(',');

const isConclusion = (f: ControlFieldKey): boolean => f === 'todConclusion' || f === 'toeConclusion';

/**
 * One canonical form for a field value, applied identically to the note side and the sheet side, so
 * differences that Excel round-tripping or the export's own formatting introduce (illegal characters
 * stripped, CRLF, section-title spacing, trailing spaces) never register as a real edit.
 */
export function canonicalField(field: ControlFieldKey, raw: string): string {
	if (field === 'todRating' || field === 'toeRating') return normalizeRating(raw);
	let text = sanitizeForExcel(raw).replace(/\r\n?/g, '\n');
	if (isConclusion(field)) text = enforceSectionSpacing(text).finalText;
	return text.split('\n').map((l) => l.replace(/\s+$/, '')).join('\n').trim();
}

/** A field value as text — strings as-is, numbers/booleans stringified, anything else (absent, objects) empty. */
export function fieldText(v: unknown): string {
	if (typeof v === 'string') return v;
	if (typeof v === 'number' || typeof v === 'boolean') return String(v);
	return '';
}

export function canonicalFields(fields: ControlFieldKey[], values: SheetFields | Record<string, unknown>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const f of fields) out[f] = canonicalField(f, fieldText((values as Record<string, unknown>)[f]));
	return out;
}

export async function hashFields(fields: ControlFieldKey[], canonical: Record<string, string>): Promise<string> {
	const payload = fields.map((f) => `${f}\u0000${canonical[f] ?? ''}`).join('\u0001');
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export type SyncVerdict =
	| { kind: 'unchanged' }
	| { kind: 'import'; why: string }
	| { kind: 'keep-mine'; why: string }
	| { kind: 'converged' }
	| { kind: 'conflict'; why: string };

/**
 * @param local hash of the note's current content, or null when there is no note yet.
 * @param sheet hash of the sheet row's current content.
 * @param record the stored common ancestor for this control (already checked against the current mapping), if any.
 */
export function classify(local: string | null, sheet: string, record: ExcelSyncRecord | undefined): SyncVerdict {
	if (local === null) return { kind: 'import', why: 'New control: not in the vault yet.' };
	if (!record) {
		return local === sheet
			? { kind: 'converged' }
			: { kind: 'conflict', why: 'Never synced before and the note and the sheet differ — there is no history to tell which is newer.' };
	}
	const sheetChanged = sheet !== record.hash && sheet !== record.ackSheetHash;
	const localChanged = local !== record.hash;
	if (!sheetChanged && !localChanged) return { kind: 'unchanged' };
	if (sheetChanged && !localChanged) return { kind: 'import', why: 'Only the spreadsheet changed since the last sync.' };
	if (!sheetChanged && localChanged) {
		return { kind: 'keep-mine', why: sheet === record.ackSheetHash && sheet !== record.hash ? 'You kept your version of this sheet content earlier.' : 'Only the note changed since the last sync.' };
	}
	if (local === sheet) return { kind: 'converged' };
	return { kind: 'conflict', why: 'Edited in BOTH the note and the spreadsheet since the last sync.' };
}
