import { getLanguageFromPath, highlightCode } from "@earendil-works/pi-coding-agent";
import { config } from "../../../config/config.ts";
import { sanitizeToolResultText } from "../../../utils/tool-result-sanitize.ts";
import { sanitizeAnsiForThemedOutput } from "./ansi-utils.ts";
import type { DiffSpan } from "./diff-inline.ts";
import {
	applyInlineSpanHighlight,
	type DiffPalette,
	type DiffTheme,
	getLineBackground,
	keepFaintAcrossResets,
	resolveShikiTheme,
} from "./diff-palette.ts";
import type { DiffLineEntry, ParsedDiffEntry } from "./diff-parse.ts";
import { normalizeCodeWhitespace } from "./diff-text.ts";
import { MAX_HL_CHARS, shikiHighlightCache } from "./shiki-highlight.ts";

export type CodeLineHighlighter = (line: string, entry: DiffLineEntry) => string;

function cleanCodeLine(line: string): string {
	return sanitizeToolResultText(line).replace(/\n/g, "");
}

export function shouldHighlightCodeBlock(code: string): boolean {
	return code.length <= MAX_HL_CHARS;
}

export function resolveLanguageFromPath(rawPath: string | undefined): string | undefined {
	if (!rawPath?.trim()) {
		return undefined;
	}
	const normalizedPath = rawPath.replace(/^@/, "").trim();
	if (!normalizedPath) {
		return undefined;
	}
	try {
		return getLanguageFromPath(normalizedPath);
	} catch {
		return undefined;
	}
}

export function createCodeLineHighlighter(
	language: string | undefined,
	theme: DiffTheme,
	entries: readonly ParsedDiffEntry[],
	invalidate?: () => void,
): CodeLineHighlighter {
	const codeEntries = entries.filter((entry): entry is DiffLineEntry => entry.kind === "line");
	const allCode = codeEntries
		.map((entry) => cleanCodeLine(normalizeCodeWhitespace(entry.content)))
		.join("\n");
	// Budget check stays on the whole visible code: over the limit nothing is highlighted.
	// Per-segment checks would let a huge diff highlight itself one segment at a time.
	const segmentLanguage = shouldHighlightCodeBlock(allCode) ? language : undefined;
	const highlightByEntry = new WeakMap<DiffLineEntry, CodeLineHighlighter>();
	let segment: DiffLineEntry[] = [];

	const flushSegment = () => {
		if (segment.length === 0) return;
		const highlight = createContiguousCodeLineHighlighter(
			segmentLanguage,
			theme,
			segment,
			invalidate,
		);
		for (const entry of segment) highlightByEntry.set(entry, highlight);
		segment = [];
	};

	// Omitted source cannot carry lexer state across a diff discontinuity.
	// Each segment is highlighted and cached on its own; the budget above still bounds one diff.
	for (const entry of entries) {
		if (entry.kind === "line") segment.push(entry);
		else flushSegment();
	}
	flushSegment();

	// Unregistered entries are only render-time materialized omissions (new objects): return raw text instead of a blank line.
	return (line, entry) => highlightByEntry.get(entry)?.(line, entry) ?? line;
}

function createContiguousCodeLineHighlighter(
	language: string | undefined,
	theme: DiffTheme,
	codeEntries: readonly DiffLineEntry[],
	invalidate?: () => void,
): CodeLineHighlighter {
	const cleanLines = codeEntries.map((entry) =>
		cleanCodeLine(normalizeCodeWhitespace(entry.content)),
	);
	const code = cleanLines.join("\n");
	// A segment is a subset of the visible code, so `segmentLanguage` already carries
	// the total budget decision; only the per-segment highlight is left to decide here.
	const shouldHighlight = language !== undefined;
	const fallbackLines = shouldHighlight
		? (() => {
				try {
					return highlightCode(code, language).map(sanitizeAnsiForThemedOutput);
				} catch {
					return cleanLines.map(sanitizeAnsiForThemedOutput);
				}
			})()
		: cleanLines.map(sanitizeAnsiForThemedOutput);
	const fallbackByEntry = new WeakMap(
		codeEntries.map((entry, index) => [entry, fallbackLines[index] ?? cleanLines[index] ?? ""]),
	);
	if (!shouldHighlight) return (line, entry) => fallbackByEntry.get(entry) ?? line;

	const shikiTheme = resolveShikiTheme(theme);
	let highlightedByEntry: WeakMap<DiffLineEntry, string> | undefined;
	const resolveHighlighted = () => {
		if (highlightedByEntry) return;
		const highlighted = shikiHighlightCache.get(
			code,
			language,
			shikiTheme,
			fallbackLines,
			invalidate,
		);
		if (highlighted) {
			highlightedByEntry = new WeakMap(
				codeEntries.map((entry, index) => [
					entry,
					sanitizeAnsiForThemedOutput(highlighted[index] ?? fallbackByEntry.get(entry) ?? ""),
				]),
			);
		}
	};
	resolveHighlighted();
	return (line, entry) => {
		resolveHighlighted();
		// Unregistered entries are only materialized omissions (new objects): return raw text instead of blank line;
		// parsed omissions already have empty content, so behavior is unchanged.
		return highlightedByEntry?.get(entry) ?? fallbackByEntry.get(entry) ?? line;
	};
}

/**
 * Generic code block highlighting (codemode `code` field, etc.): starts with Pi's synchronous
 * `highlightCode` so frame 1 is colored, then upgrades asynchronously with Shiki (sharing cache
 * and theme resolution with diff) and invokes `invalidate` on completion. Returns line array
 * matching source lines 1-to-1; falls back to baseline when language is unknown or Shiki isn't ready.
 */
export function createCodeBlockHighlighter(
	code: string,
	language: string | undefined,
	theme: DiffTheme,
	invalidate?: () => void,
): () => string[] {
	const cleanCode = sanitizeToolResultText(code).replace(/\r/g, "");
	const cleanLines = cleanCode.split("\n").map(cleanCodeLine);
	if (!language || !shouldHighlightCodeBlock(cleanCode)) {
		return () => cleanLines.map(sanitizeAnsiForThemedOutput);
	}
	let fallback: string[];
	try {
		fallback = highlightCode(cleanCode, language).map(sanitizeAnsiForThemedOutput);
	} catch {
		fallback = cleanLines.map(sanitizeAnsiForThemedOutput);
	}
	const shikiTheme = resolveShikiTheme(theme);
	let highlighted: string[] | undefined;
	const resolve = () => {
		if (highlighted) return;
		const result = shikiHighlightCache.get(cleanCode, language, shikiTheme, fallback, invalidate);
		if (result) highlighted = result.map(sanitizeAnsiForThemedOutput);
	};
	resolve();
	return () => {
		resolve();
		return highlighted ?? fallback;
	};
}

export function highlightDiffLine(
	codeText: string,
	entry: DiffLineEntry,
	inlineHighlights: WeakMap<DiffLineEntry, DiffSpan[]>,
	palette: DiffPalette,
	highlightLine: CodeLineHighlighter,
	containerBgAnsi: string | undefined,
): { highlighted: string; rowBg: string | undefined } {
	// Claude palette: skip syntax highlighting on removed lines (observed CC behavior); token-level emphasis bg still applies.
	const skipSyntax = config.diffPalette === "claude" && entry.lineKind === "remove";
	const syntaxHighlighted = skipSyntax ? codeText : highlightLine(codeText, entry);
	const rowBg = getLineBackground(entry.lineKind, palette, false);
	const emphasisBg = getLineBackground(entry.lineKind, palette, true);
	const inlineSpans = inlineHighlights.get(entry) ?? [];
	const highlighted = applyInlineSpanHighlight(
		codeText,
		syntaxHighlighted,
		inlineSpans,
		emphasisBg,
		rowBg,
		containerBgAnsi,
	);
	// Dim context lines so +/- rows stand out in long diffs; changed lines keep full brightness.
	return {
		highlighted: entry.lineKind === "context" ? keepFaintAcrossResets(highlighted) : highlighted,
		rowBg,
	};
}
