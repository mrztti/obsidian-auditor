import type { ControlRating } from './controlNote';

/** Turns free-text rating cells (e.g. "Non-conformant", "Conform w/ observation") into the canonical rating code. */
export function normalizeRating(raw: string): ControlRating {
	const v = raw.trim();
	if (v === 'C' || v === 'C*' || v === 'NC' || v === '-') return v;
	const lower = v.toLowerCase();
	if (!lower) return '';
	if (lower === 'n/a' || lower === 'na' || lower === 'not applicable') return '-';
	if (lower.includes('non') && lower.includes('conform')) return 'NC';
	if (lower.includes('conform') && (lower.includes('*') || lower.includes('observ') || lower.includes('minor'))) return 'C*';
	if (lower.includes('conform')) return 'C';
	return '';
}

/**
 * XML 1.0 (what sharedStrings.xml and every worksheet XML is) forbids most ASCII control
 * characters outright (`Char ::= #x9 | #xA | #xD | [#x20-#xD7FF] | [#xE000-#xFFFD] |
 * [#x10000-#x10FFFF]`) and unpaired surrogates. Written text here ultimately comes from drafted
 * conclusions and whatever the source evidence/PDF extraction produced, which can silently carry a
 * stray NUL, form feed, or similar byte without it being visible anywhere in the UI — a single one
 * is enough for Excel to refuse the file outright ("we found a problem with some content") and
 * discard whole sheets while "recovering" it. Every string actually written to a cell is sanitized
 * through this first, rather than trusting the source was already clean.
 */
// eslint-disable-next-line no-control-regex -- stripping these control characters is the entire point
const ILLEGAL_XML_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F￾￿]/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]/g;

export function sanitizeForExcel(text: string): string {
	return text.replace(ILLEGAL_XML_CHARS, '').replace(LONE_SURROGATE, (m) => m.slice(0, -1));
}

/**
 * Conclusion text follows the structure the writing rules dictate — "Findings:", then
 * "Observations/Recommendations:" (or just "Observations:"/"Recommendations:"), then "Evidence:" —
 * but the model doesn't always keep the title on its own line (e.g. "Findings: No policies were
 * found…"), so this matches the title as a PREFIX of the line, case-insensitively, leaving whatever
 * follows it on that same line untouched.
 */
const SECTION_TITLE_PATTERN = /^(Findings?|Observations?\s*\/\s*Recommendations?|Observations?|Recommendations?|Evidence)\s*:/i;
const FINDINGS_TITLE_PATTERN = /^Findings?\s*:/i;

interface SectionTitleMatch {
	/** The matched title text (including leading whitespace and the colon) — the part made bold. */
	prefix: string;
	isFindings: boolean;
}

function matchSectionTitle(line: string): SectionTitleMatch | null {
	const leadingWs = /^\s*/.exec(line)?.[0] ?? '';
	const rest = line.slice(leadingWs.length);
	const m = SECTION_TITLE_PATTERN.exec(rest);
	if (!m) return null;
	return { prefix: leadingWs + m[0], isFindings: FINDINGS_TITLE_PATTERN.test(rest) };
}

/**
 * Rewrites conclusion text so every recognized section title (FR: "make each of the section titles
 * bold… and enforce that they have an empty line above all of them except for finding") gets
 * exactly one blank line directly above it — collapsing any existing run of blank lines down to
 * one, or inserting one if there isn't any — while "Findings"/"Finding" is left exactly where it
 * is, never gaining a forced blank line above it (it's the section that opens the conclusion).
 * Returns the rewritten text plus the character ranges (into that text) that should be bolded.
 */
export function enforceSectionSpacing(text: string): { finalText: string; boldRanges: [number, number][] } {
	const lines = text.replace(/\r\n/g, '\n').split('\n');
	const outLines: string[] = [];
	const boldByLine = new Map<number, number>(); // output line index -> bold prefix length

	for (const line of lines) {
		const title = matchSectionTitle(line);
		if (title && !title.isFindings) {
			while (outLines.length > 0 && outLines[outLines.length - 1]?.trim() === '') outLines.pop();
			if (outLines.length > 0) outLines.push('');
		}
		if (title) boldByLine.set(outLines.length, title.prefix.length);
		outLines.push(line);
	}

	const finalText = outLines.join('\n');
	const boldRanges: [number, number][] = [];
	let offset = 0;
	for (let i = 0; i < outLines.length; i++) {
		const boldLength = boldByLine.get(i);
		if (boldLength !== undefined) boldRanges.push([offset, offset + boldLength]);
		offset += (outLines[i]?.length ?? 0) + 1;
	}
	return { finalText, boldRanges };
}

