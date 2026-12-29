/**
 * Rich unified diff rendering for `edit` / `write` results (46be1b6 ccstyle aesthetic).
 *
 * Features:
 *   - Theme-aware light/dark pastel/deep row tint backgrounds derived from the active theme's
 *     diff foreground hues (`toolDiffAdded`/`success` and `toolDiffRemoved`/`error`).
 *   - Word-level inline diff emphasis (`diffWordsWithSpace`) highlighting exact changed tokens
 *     on paired remove/add lines with a deeper tint.
 *   - Syntax highlighting across added, removed, and context lines via Pi's `highlightCode`.
 *   - Crisp line-number gutter + `▌` change bar + `│` divider + `⋮` omission markers.
 *   - Compact `⎿ +A -D` summary header with a right-aligned `[━━━]` ratio meter on larger diffs.
 */

import { getLanguageFromPath, highlightCode } from "@earendil-works/pi-coding-agent";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Color,
	colorToRgb,
	sliceByColumn,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { diffWordsWithSpace } from "diff";

export type DiffRowKind = "add" | "remove" | "context" | "meta" | "omission";

export type DiffRow = {
	kind: DiffRowKind;
	/** Source line number when the diff carries one. */
	lineNumber: number | null;
	content: string;
};

export type DiffSummary = { added: number; removed: number };

export type DiffSpan = { start: number; end: number };

export type DiffPalette = {
	addRowBgAnsi: string;
	removeRowBgAnsi: string;
	addEmphasisBgAnsi: string;
	removeEmphasisBgAnsi: string;
};

type Rgb = { r: number; g: number; b: number };

/** `+12 text`, `-12 text`, ` 12 text`, and plain `@@` / `+++` headers. */
const PI_ROW = /^([+\- ])\s*(\d+)?\s?\|?(.*)$/;

function classify(prefix: string): DiffRowKind {
	if (prefix === "+") return "add";
	if (prefix === "-") return "remove";
	return "context";
}

/**
 * Parse Pi's display diff (`+12 line`, `-12 line`, ` 12 ctx`, `   ...`, `@@ ... @@`).
 * Internal `...` lines become `omission` separators (`⋮`); trailing omissions after the last
 * code line are dropped so diffs end cleanly.
 */
export function parseDiff(diff: string): DiffRow[] {
	const rows: DiffRow[] = [];
	for (const raw of diff.split("\n")) {
		if (!raw) continue;
		if (/^\s*\.\.\.\s*$/.test(raw)) {
			rows.push({ kind: "omission", lineNumber: null, content: "…" });
			continue;
		}
		if (raw.startsWith("@@") || raw.startsWith("+++") || raw.startsWith("---")) {
			rows.push({ kind: "meta", lineNumber: null, content: raw });
			continue;
		}
		const match = PI_ROW.exec(raw);
		if (!match) {
			rows.push({ kind: "context", lineNumber: null, content: raw });
			continue;
		}
		const [, prefix = " ", digits, rest = ""] = match;
		const content = rest.replace(/^\|/, "");
		if (!content.trim() && !digits) continue;
		rows.push({
			kind: classify(prefix),
			lineNumber: digits ? Number(digits) : null,
			content,
		});
	}
	// Drop leading/trailing omission markers that do not separate visible diff regions.
	let lastCode = -1;
	for (let i = rows.length - 1; i >= 0; i--) {
		if (rows[i]?.kind !== "omission") {
			lastCode = i;
			break;
		}
	}
	return rows.filter((row, index) => row.kind !== "omission" || (index > 0 && index < lastCode));
}

export function summarizeDiff(rows: readonly DiffRow[]): DiffSummary {
	let added = 0;
	let removed = 0;
	for (const row of rows) {
		if (row.kind === "add") added += 1;
		else if (row.kind === "remove") removed += 1;
	}
	return { added, removed };
}

/** Build rows for a freshly written file: every line is an addition. */
export function rowsForContent(content: string): DiffRow[] {
	return content
		.split("\n")
		.filter((line, index, all) => !(index === all.length - 1 && line === ""))
		.map((line, index) => ({ kind: "add" as const, lineNumber: index + 1, content: line }));
}

/** Keep the diff readable when collapsed: the first `limit` rows, everything else counted as hidden. */
export function limitRows(rows: readonly DiffRow[], limit: number): { rows: DiffRow[]; hidden: number } {
	if (limit <= 0 || rows.length <= limit) return { rows: [...rows], hidden: 0 };
	return { rows: rows.slice(0, limit), hidden: rows.length - limit };
}

// ── theme-aware diff tint palette ────────────────────────────────────────────
const ANSI_RESET = "\x1b[0m";
const ANSI_SGR_RE = /\x1b\[([0-9;]*)m/g;

type TintTarget = { lightness: number; minSat: number; maxSat: number };
const DARK_ROW_TINT: TintTarget = { lightness: 0.18, minSat: 0.24, maxSat: 0.34 };
const DARK_EMPHASIS_TINT: TintTarget = { lightness: 0.27, minSat: 0.38, maxSat: 0.52 };
const LIGHT_ROW_TINT: TintTarget = { lightness: 0.93, minSat: 0.36, maxSat: 0.5 };
const LIGHT_EMPHASIS_TINT: TintTarget = { lightness: 0.855, minSat: 0.44, maxSat: 0.58 };

function clamp01(value: number): number {
	return value < 0 ? 0 : value > 1 ? 1 : value;
}

function rgbToHsl({ r, g, b }: Rgb): { h: number; s: number; l: number } {
	const rn = clamp01(r / 255);
	const gn = clamp01(g / 255);
	const bn = clamp01(b / 255);
	const max = Math.max(rn, gn, bn);
	const min = Math.min(rn, gn, bn);
	const l = (max + min) / 2;
	if (max === min) return { h: 0, s: 0, l };
	const d = max - min;
	const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
	let h = 0;
	if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
	else if (max === gn) h = (bn - rn) / d + 2;
	else h = (rn - gn) / d + 4;
	return { h: h / 6, s, l };
}

function hslToRgb({ h, s, l }: { h: number; s: number; l: number }): Rgb {
	if (s <= 0) {
		const v = Math.round(l * 255);
		return { r: v, g: v, b: v };
	}
	const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
	const p = 2 * l - q;
	const channel = (raw: number) => {
		const t = raw < 0 ? raw + 1 : raw > 1 ? raw - 1 : raw;
		if (t < 1 / 6) return p + (q - p) * 6 * t;
		if (t < 1 / 2) return q;
		if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
		return p;
	};
	return {
		r: Math.round(channel(h + 1 / 3) * 255),
		g: Math.round(channel(h) * 255),
		b: Math.round(channel(h - 1 / 3) * 255),
	};
}

function tintedBgAnsi(fg: Rgb, target: TintTarget): string {
	const hsl = rgbToHsl(fg);
	const rgb = hslToRgb({
		h: hsl.h,
		s: Math.max(target.minSat, Math.min(target.maxSat, hsl.s)),
		l: target.lightness,
	});
	return `\x1b[48;2;${rgb.r};${rgb.g};${rgb.b}m`;
}

function parseRgbFromAnsi(ansi: string | undefined): Rgb | null {
	if (!ansi) return null;
	const tc = /\x1b\[(?:3|4)8;2;(\d{1,3});(\d{1,3});(\d{1,3})m/.exec(ansi);
	if (!tc) return null;
	return {
		r: Math.min(255, Number(tc[1])),
		g: Math.min(255, Number(tc[2])),
		b: Math.min(255, Number(tc[3])),
	};
}

function readSlotRgb(theme: Theme, kind: "fg" | "bg", slot: string): Rgb | null {
	const anyTheme = theme as unknown as {
		getFgAnsi?: (s: string) => string;
		getBgAnsi?: (s: string) => string;
		colors?: Record<string, Color>;
	};
	try {
		const ansi = kind === "fg" ? anyTheme.getFgAnsi?.(slot) : anyTheme.getBgAnsi?.(slot);
		const parsed = parseRgbFromAnsi(ansi);
		if (parsed) return parsed;
	} catch {
		// Fall through to theme.colors.
	}
	const color = anyTheme.colors?.[slot];
	if (color) {
		try {
			const { r, g, b } = colorToRgb(color);
			return { r, g, b };
		} catch {
			return null;
		}
	}
	return null;
}

function luminance({ r, g, b }: Rgb): number {
	return (r * 299 + g * 587 + b * 114) / 1000;
}

/** Derive soft, legible row & inline-emphasis background tints for either dark or light themes. */
export function resolveDiffPalette(theme: Theme): DiffPalette {
	const bgSample = readSlotRgb(theme, "bg", "toolPendingBg") ?? readSlotRgb(theme, "bg", "userMessageBg");
	let dark = true;
	if (bgSample) {
		dark = luminance(bgSample) < 128;
	} else {
		const textSample = readSlotRgb(theme, "fg", "text");
		if (textSample) dark = luminance(textSample) >= 128;
	}

	const addFg = readSlotRgb(theme, "fg", "toolDiffAdded") ?? readSlotRgb(theme, "fg", "success") ?? { r: 88, g: 173, b: 88 };
	const removeFg = readSlotRgb(theme, "fg", "toolDiffRemoved") ?? readSlotRgb(theme, "fg", "error") ?? { r: 196, g: 98, b: 98 };

	return {
		addRowBgAnsi: tintedBgAnsi(addFg, dark ? DARK_ROW_TINT : LIGHT_ROW_TINT),
		removeRowBgAnsi: tintedBgAnsi(removeFg, dark ? DARK_ROW_TINT : LIGHT_ROW_TINT),
		addEmphasisBgAnsi: tintedBgAnsi(addFg, dark ? DARK_EMPHASIS_TINT : LIGHT_EMPHASIS_TINT),
		removeEmphasisBgAnsi: tintedBgAnsi(removeFg, dark ? DARK_EMPHASIS_TINT : LIGHT_EMPHASIS_TINT),
	};
}

// ── word-level inline diff highlights ────────────────────────────────────────
const MAX_INLINE_LENGTH = 600;
const MIN_INLINE_SIMILARITY = 0.25;

/**
 * Compute changed character spans for a paired remove/add line using `diffWordsWithSpace`.
 * For very long lines (`> MAX_INLINE_LENGTH`), trims common prefix/suffix first so inline
 * highlights and change-focused collapsed windows still work without blowing up diff cost.
 */
export function computeInlineSpans(
	removed: string,
	added: string,
): { removed: DiffSpan[]; added: DiffSpan[] } | null {
	if (!removed || !added) return null;

	let prefixLen = 0;
	let suffixLen = 0;
	let remTarget = removed;
	let addTarget = added;
	let outerShared = 0;

	if (removed.length > MAX_INLINE_LENGTH || added.length > MAX_INLINE_LENGTH) {
		const minLen = Math.min(removed.length, added.length);
		while (prefixLen < minLen && removed.charCodeAt(prefixLen) === added.charCodeAt(prefixLen)) {
			prefixLen += 1;
		}
		if (prefixLen > 0) {
			const prev = removed.charCodeAt(prefixLen - 1);
			if (prev >= 0xd800 && prev <= 0xdbff) prefixLen -= 1;
		}
		// Snap back to a word boundary (bounded) so `diffWordsWithSpace` highlights whole tokens.
		let prefixBack = 0;
		while (prefixLen > 0 && prefixBack < 64 && /\w/.test(removed[prefixLen - 1]!)) {
			prefixLen -= 1;
			prefixBack += 1;
		}
		const maxSuffix = minLen - prefixLen;
		while (
			suffixLen < maxSuffix &&
			removed.charCodeAt(removed.length - 1 - suffixLen) === added.charCodeAt(added.length - 1 - suffixLen)
		) {
			suffixLen += 1;
		}
		if (suffixLen > 0) {
			const first = removed.charCodeAt(removed.length - suffixLen);
			if (first >= 0xdc00 && first <= 0xdfff) suffixLen -= 1;
		}
		let suffixBack = 0;
		while (suffixLen > 0 && suffixBack < 64 && /\w/.test(removed[removed.length - suffixLen]!)) {
			suffixLen -= 1;
			suffixBack += 1;
		}

		remTarget = removed.slice(prefixLen, removed.length - suffixLen);
		addTarget = added.slice(prefixLen, added.length - suffixLen);
		outerShared =
			removed.slice(0, prefixLen).replace(/\s+/g, "").length +
			removed.slice(removed.length - suffixLen).replace(/\s+/g, "").length;

		// If the differing middle is still huge, highlight the whole differing slice when similarity holds.
		if (remTarget.length > MAX_INLINE_LENGTH || addTarget.length > MAX_INLINE_LENGTH) {
			const remNonWs = remTarget.replace(/\s+/g, "").length;
			const addNonWs = addTarget.replace(/\s+/g, "").length;
			const denom = Math.max(1, outerShared + Math.max(remNonWs, addNonWs));
			if (outerShared / denom < MIN_INLINE_SIMILARITY) return null;
			const remSpans: DiffSpan[] =
				remTarget.length > 0 ? [{ start: prefixLen, end: removed.length - suffixLen }] : [];
			const addSpans: DiffSpan[] =
				addTarget.length > 0 ? [{ start: prefixLen, end: added.length - suffixLen }] : [];
			return remSpans.length === 0 && addSpans.length === 0 ? null : { removed: remSpans, added: addSpans };
		}
	}

	const parts = diffWordsWithSpace(remTarget, addTarget);
	let shared = outerShared;
	let totalRemoved = 0;
	let totalAdded = 0;
	let remPos = prefixLen;
	let addPos = prefixLen;
	const remSpans: DiffSpan[] = [];
	const addSpans: DiffSpan[] = [];

	for (const part of parts) {
		const len = part.value.length;
		const nonWs = part.value.replace(/\s+/g, "").length;
		if (part.removed) {
			remSpans.push({ start: remPos, end: remPos + len });
			remPos += len;
			totalRemoved += nonWs;
		} else if (part.added) {
			addSpans.push({ start: addPos, end: addPos + len });
			addPos += len;
			totalAdded += nonWs;
		} else {
			remPos += len;
			addPos += len;
			shared += nonWs;
		}
	}
	const denom = Math.max(1, shared + Math.max(totalRemoved, totalAdded));
	if (shared / denom < MIN_INLINE_SIMILARITY) return null;
	if (remSpans.length === 0 && addSpans.length === 0) return null;
	return { removed: remSpans, added: addSpans };
}

/** Pair adjacent remove/add blocks and compute per-row inline highlight spans. */
function buildInlineSpanMap(rows: readonly DiffRow[], normContent: readonly string[]): Map<number, DiffSpan[]> {
	const map = new Map<number, DiffSpan[]>();
	let i = 0;
	while (i < rows.length) {
		if (rows[i]?.kind !== "remove") {
			i += 1;
			continue;
		}
		const remStart = i;
		while (i < rows.length && rows[i]?.kind === "remove") i += 1;
		const addStart = i;
		while (i < rows.length && rows[i]?.kind === "add") i += 1;
		const remCount = addStart - remStart;
		const addCount = i - addStart;
		const pairs = Math.min(remCount, addCount);
		for (let p = 0; p < pairs; p++) {
			const pair = computeInlineSpans(normContent[remStart + p]!, normContent[addStart + p]!);
			if (!pair) continue;
			if (pair.removed.length > 0) map.set(remStart + p, pair.removed);
			if (pair.added.length > 0) map.set(addStart + p, pair.added);
		}
	}
	return map;
}

/** Re-apply `bg` after any SGR reset (`\x1b[0m` or `\x1b[49m`) so tinted rows stay solid. */
function keepBg(text: string, bg: string): string {
	if (!text.includes("\x1b[")) return text;
	return text.replace(ANSI_SGR_RE, (seq, raw: string) => {
		const codes = raw === "" ? [0] : raw.split(";").map(Number);
		if (codes.includes(0) || codes.includes(49)) return `${seq}${bg}`;
		return seq;
	});
}

/**
 * Overlay row background and optional inline-emphasis spans onto a syntax-highlighted ANSI line.
 * Visible character indices map cleanly onto `spans` without disturbing ANSI foreground escapes.
 */
function paintTintedCode(
	ansiCode: string,
	rowBg: string,
	emphasisBg: string,
	spans: readonly DiffSpan[] | undefined,
): string {
	if (!spans || spans.length === 0) {
		return `${rowBg}${keepBg(ansiCode, rowBg)}`;
	}
	let out = rowBg;
	let visibleIndex = 0;
	let spanIdx = 0;
	let inEmphasis = false;
	let i = 0;

	const currentBg = () => (inEmphasis ? emphasisBg : rowBg);

	while (i < ansiCode.length) {
		if (ansiCode[i] === "\x1b" && ansiCode[i + 1] === "[") {
			let end = i + 2;
			while (end < ansiCode.length) {
				const code = ansiCode.charCodeAt(end);
				end += 1;
				if (code >= 0x40 && code <= 0x7e) break;
			}
			const seq = ansiCode.slice(i, end);
			out += keepBg(seq, currentBg());
			i = end;
			continue;
		}
		while (spanIdx < spans.length && visibleIndex >= spans[spanIdx]!.end) spanIdx += 1;
		const shouldEmphasize = spanIdx < spans.length && visibleIndex >= spans[spanIdx]!.start;
		if (shouldEmphasize !== inEmphasis) {
			inEmphasis = shouldEmphasize;
			out += currentBg();
		}
		out += ansiCode[i];
		visibleIndex += 1;
		i += 1;
	}
	if (inEmphasis) out += rowBg;
	return out;
}

// ── rendering ────────────────────────────────────────────────────────────────
function numberColumnWidth(rows: readonly DiffRow[]): number {
	let widest = 0;
	for (const row of rows) {
		if (row.lineNumber === null) continue;
		widest = Math.max(widest, String(row.lineNumber).length);
	}
	return widest;
}

function normalizeTabs(text: string): string {
	return text.replace(/\t/g, "  ");
}

function highlightLines(lines: readonly string[], language: string | undefined): string[] {
	if (!language || lines.length === 0) return [];
	try {
		return highlightCode(lines.join("\n"), language);
	} catch {
		return [];
	}
}

/**
 * Clip a styled diff line to `codeBudget` columns.
 * When `spans` mark inline edits further right than the default left-anchored view,
 * shift the visible window around the first change with left context and `…` markers
 * so collapsed diffs still show what actually changed.
 */
function sliceDiffWindow(
	styledCode: string,
	plainText: string,
	codeBudget: number,
	spans: readonly DiffSpan[] | undefined,
	theme: Theme,
	rowBg?: string,
): { text: string; clipped: boolean } {
	const totalWidth = visibleWidth(plainText);
	if (totalWidth <= codeBudget) return { text: styledCode, clipped: false };
	if (codeBudget <= 2) {
		return { text: truncateToWidth(styledCode, codeBudget, "…"), clipped: true };
	}

	let startCol = 0;
	const firstSpan = spans?.[0];
	if (firstSpan) {
		const changeCol = visibleWidth(plainText.slice(0, firstSpan.start));
		const changeEndCol = visibleWidth(plainText.slice(0, firstSpan.end));
		const leftContext = Math.min(16, Math.max(4, Math.floor(codeBudget * 0.25)));
		if (changeEndCol > codeBudget - 1 && changeCol >= leftContext) {
			startCol = Math.max(0, changeCol - leftContext);
			const maxStart = Math.max(0, totalWidth - (codeBudget - 1));
			if (startCol > maxStart) startCol = maxStart;
		}
	}

	const hasLeft = startCol > 0;
	const hasRight = startCol + (codeBudget - (hasLeft ? 1 : 0)) < totalWidth;
	const sliceBudget = Math.max(0, codeBudget - (hasLeft ? 1 : 0) - (hasRight ? 1 : 0));
	const core = sliceBudget > 0 ? sliceByColumn(styledCode, startCol, sliceBudget, true) : "";
	const ellipsis = rowBg ? `${rowBg}${keepBg(theme.fg("dim", "…"), rowBg)}` : theme.fg("dim", "…");
	const leftMark = hasLeft ? ellipsis : "";
	const rightMark = hasRight ? ellipsis : "";
	return { text: `${leftMark}${core}${rightMark}`, clipped: true };
}

function renderDiffRowsDetailed(
	rows: readonly DiffRow[],
	width: number,
	filePath: string | undefined,
	theme: Theme,
	wrap: boolean,
): { lines: string[]; clippedLines: number } {
	if (rows.length === 0) return { lines: [], clippedLines: 0 };
	const language = filePath ? getLanguageFromPath(filePath) : undefined;
	const numberWidth = numberColumnWidth(rows);
	const palette = resolveDiffPalette(theme);

	// Highlight each polarity as a cohesive block so multi-line strings/comments stay accurate.
	const normContent = rows.map((row) => normalizeTabs(row.content));
	const inlineMap = buildInlineSpanMap(rows, normContent);
	const addIndices: number[] = [];
	const removeIndices: number[] = [];
	const contextIndices: number[] = [];
	for (let i = 0; i < rows.length; i++) {
		const kind = rows[i]!.kind;
		if (kind === "add") addIndices.push(i);
		else if (kind === "remove") removeIndices.push(i);
		else if (kind === "context") contextIndices.push(i);
	}

	const highlighted = new Map<number, string>();
	const fillHighlighted = (indices: readonly number[]) => {
		const result = highlightLines(
			indices.map((idx) => normContent[idx]!),
			language,
		);
		for (let k = 0; k < indices.length; k++) {
			if (result[k] !== undefined) highlighted.set(indices[k]!, result[k]!);
		}
	};
	fillHighlighted(addIndices);
	fillHighlighted(removeIndices);
	fillHighlighted(contextIndices);

	const blankNumSegment = numberWidth > 0 ? " ".repeat(numberWidth + 1) : "";
	const divider = theme.fg("dim", "│ ");
	const contDivider = theme.fg("dim", "┆ ");
	const gutterPlainWidth = (numberWidth > 0 ? numberWidth + 1 : 0) + 1 + 2;
	const codeBudget = Math.max(1, width - gutterPlainWidth);

	const lines: string[] = [];
	let clippedLines = 0;

	for (let i = 0; i < rows.length; i++) {
		const row = rows[i]!;
		if (row.kind === "meta") {
			const color = row.content.startsWith("@@") ? "accent" : "muted";
			lines.push(truncateToWidth(theme.fg(color, row.content), width, "…"));
			continue;
		}
		if (row.kind === "omission") {
			const pad = numberWidth > 0 ? " ".repeat(numberWidth) : "";
			lines.push(truncateToWidth(theme.fg("dim", `${pad} ⋮`), width, ""));
			continue;
		}

		const numRaw = row.lineNumber === null ? " ".repeat(numberWidth) : String(row.lineNumber).padStart(numberWidth);
		const numColor = row.kind === "add" ? "success" : row.kind === "remove" ? "error" : "dim";
		const numSegment = numberWidth > 0 ? `${theme.fg(numColor, numRaw)} ` : "";
		const bar =
			row.kind === "add"
				? theme.fg("success", "▌")
				: row.kind === "remove"
					? theme.fg("error", "▌")
					: " ";

		const plainText = normContent[i]!;
		const rawCode = highlighted.get(i) ?? plainText;

		if (row.kind === "add" || row.kind === "remove") {
			const rowBg = row.kind === "add" ? palette.addRowBgAnsi : palette.removeRowBgAnsi;
			const emphBg = row.kind === "add" ? palette.addEmphasisBgAnsi : palette.removeEmphasisBgAnsi;
			const spans = inlineMap.get(i);
			const painted = paintTintedCode(rawCode, rowBg, emphBg, spans);
			const firstGutter = `${rowBg}${keepBg(`${numSegment}${bar}${divider}`, rowBg)}`;

			if (wrap) {
				const wrapped = visibleWidth(plainText) > codeBudget ? wrapTextWithAnsi(painted, codeBudget) : [painted];
				const contGutter = `${rowBg}${keepBg(`${blankNumSegment}${bar}${contDivider}`, rowBg)}`;
				for (let s = 0; s < wrapped.length; s++) {
					const seg = wrapped[s]!;
					const fillPad = " ".repeat(Math.max(0, codeBudget - visibleWidth(seg)));
					const gutter = s === 0 ? firstGutter : contGutter;
					lines.push(`${gutter}${seg}${rowBg}${fillPad}${ANSI_RESET}`);
				}
			} else {
				const { text: body, clipped } = sliceDiffWindow(painted, plainText, codeBudget, spans, theme, rowBg);
				if (clipped) clippedLines += 1;
				const fillPad = " ".repeat(Math.max(0, codeBudget - visibleWidth(body)));
				lines.push(`${firstGutter}${body}${rowBg}${fillPad}${ANSI_RESET}`);
			}
		} else {
			const styledContext = highlighted.has(i) ? rawCode : theme.fg("dim", rawCode);
			if (wrap) {
				const wrapped =
					visibleWidth(plainText) > codeBudget ? wrapTextWithAnsi(styledContext, codeBudget) : [styledContext];
				for (let s = 0; s < wrapped.length; s++) {
					const prefix = s === 0 ? `${numSegment}${bar}${divider}` : `${blankNumSegment}${bar}${contDivider}`;
					lines.push(`${prefix}${wrapped[s]!}`);
				}
			} else {
				const { text: body, clipped } = sliceDiffWindow(styledContext, plainText, codeBudget, undefined, theme);
				if (clipped) clippedLines += 1;
				lines.push(`${numSegment}${bar}${divider}${body}`);
			}
		}
	}
	return { lines, clippedLines };
}

/**
 * Render diff rows within `width`: syntax-highlighted code, theme-aware soft tinted row
 * backgrounds, word-level inline diff emphasis, line-number gutter, and `▌│` change bar.
 * When `options.wrap` is true, long lines soft-wrap with a `▌┆` continuation gutter;
 * otherwise long lines use a change-focused horizontal window.
 */
export function renderDiffRows(
	rows: readonly DiffRow[],
	width: number,
	filePath: string | undefined,
	theme: Theme,
	options?: { wrap?: boolean },
): string[] {
	return renderDiffRowsDetailed(rows, width, filePath, theme, Boolean(options?.wrap)).lines;
}

/** `3 added, 1 removed` — omitted when the diff is empty. */
export function formatSummary(summary: DiffSummary): string | undefined {
	const parts: string[] = [];
	if (summary.added > 0) parts.push(`${summary.added} added`);
	if (summary.removed > 0) parts.push(`${summary.removed} removed`);
	return parts.length > 0 ? parts.join(", ") : undefined;
}

const METER_MIN_CHANGES = 10;

/** Compact `[━━━━━]` added/removed ratio bar shown on the right of larger diffs. */
function renderStatMeter(summary: DiffSummary, width: number, theme: Theme): string | null {
	const total = summary.added + summary.removed;
	if (total < METER_MIN_CHANGES || width < 26) return null;
	const slots = Math.max(8, Math.min(20, Math.floor(width / 10)));
	let addSlots = Math.round((summary.added / total) * slots);
	if (summary.added > 0 && addSlots === 0) addSlots = 1;
	if (summary.removed > 0 && addSlots >= slots) addSlots = slots - 1;
	const remSlots = Math.max(0, slots - addSlots);
	const addBar = addSlots > 0 ? theme.fg("success", "━".repeat(addSlots)) : "";
	const remBar = remSlots > 0 ? theme.fg("error", "━".repeat(remSlots)) : "";
	return `${theme.fg("dim", "[")}${addBar}${remBar}${theme.fg("dim", "]")}`;
}

/** `└ +A -D` header row, with an optional right-aligned ratio meter on larger diffs. */
export function renderDiffHeader(
	summary: DiffSummary,
	width: number,
	theme: Theme,
	options?: { prefix?: string; label?: string },
): string {
	const prefix = options?.prefix ?? `${theme.fg("dim", "└")} `;
	const counts =
		options?.label && summary.added === 0 && summary.removed === 0
			? theme.fg("muted", options.label)
			: `${theme.fg("success", `+${summary.added}`)} ${theme.fg("error", `-${summary.removed}`)}${options?.label ? theme.fg("dim", ` · ${options.label}`) : ""}`;
	const left = `${prefix}${counts}`;
	const meter = renderStatMeter(summary, width, theme);
	if (!meter) return truncateToWidth(left, width, "…");
	const gap = width - visibleWidth(left) - visibleWidth(meter);
	if (gap < 2) return truncateToWidth(left, width, "…");
	return `${left}${" ".repeat(gap)}${meter}`;
}

/**
 * Collapsed diff: a few leading rows with change-focused horizontal windows plus an expand hint
 * when rows or long lines are clipped. Expanded diffs show all rows with soft-wrapped long lines.
 */
export function renderDiff(
	rows: readonly DiffRow[],
	options: {
		width: number;
		filePath?: string;
		expanded: boolean;
		collapsedLines: number;
		theme: Theme;
		expandHint?: string;
	},
): string[] {
	const { rows: visible, hidden } = options.expanded
		? { rows: [...rows], hidden: 0 }
		: limitRows(rows, options.collapsedLines);
	const { lines, clippedLines } = renderDiffRowsDetailed(
		visible,
		options.width,
		options.filePath,
		options.theme,
		options.expanded,
	);
	const hint = options.expandHint ? ` · ${options.expandHint}` : "";
	if (hidden > 0) {
		lines.push(
			truncateToWidth(
				options.theme.fg("dim", `… ${hidden} more line${hidden === 1 ? "" : "s"}${hint}`),
				options.width,
				"…",
			),
		);
	} else if (!options.expanded && clippedLines > 0) {
		lines.push(
			truncateToWidth(
				options.theme.fg("dim", `… ${clippedLines} long line${clippedLines === 1 ? "" : "s"} clipped${hint}`),
				options.width,
				"…",
			),
		);
	}
	return lines;
}
