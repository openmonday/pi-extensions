import { type Component, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { structuredPatch } from "diff";
import type { ToolDisplayConfig } from "../../../config/config.ts";
import { sanitizeToolResultText } from "../../../utils/tool-result-sanitize.ts";
import { showMoreHintText } from "../names.ts";
import { renderCollapsedPreview, selectCollapsedPreviewEntries } from "./diff-collapsed-preview.ts";
import {
	createDiffRenderCache,
	type DiffRenderOptions,
	type DisplayConfigInput,
	displayConfigCacheKey,
	normalizeCollapsedHintLine,
	RICH_DIFF_COMPONENT,
	resolveDiffIndicatorMode,
	resolveLiveDisplayConfig,
} from "./diff-component.ts";
import { renderDiffFrameLine, renderSingleDiffRow, renderWriteHeader } from "./diff-header.ts";
import {
	type CodeLineHighlighter,
	createCodeLineHighlighter,
	resolveLanguageFromPath,
} from "./diff-highlight.ts";
import {
	buildInlineHighlightMap,
	buildSplitRows,
	type DiffSpan,
	type SplitDiffRow,
} from "./diff-inline.ts";
import {
	canRenderSplitLayout,
	type DiffRenderContext,
	type RenderedRow,
	renderCompact,
	renderSplit,
	renderUnified,
} from "./diff-layout.ts";
import {
	applyLineLimit,
	clampDiffLinesToWidth,
	clampDiffLineToWidth,
	resolveDiffDisplayLimit,
	resolveDiffProcessBudget,
	resolveWriteCollapsedLimit,
	takeEntriesForLineBudget,
	takeSplitRowsForBudget,
} from "./diff-limits.ts";
import { type DiffTheme, resolveDiffPalette } from "./diff-palette.ts";
import {
	collectDiffStats,
	type DiffLineEntry,
	type DiffStats,
	getLineNumberWidth,
	type ParsedDiffEntry,
} from "./diff-parse.ts";
import {
	buildDiffSummaryText,
	type DiffPresentationMode,
	normalizeDiffRenderWidth,
	resolveDiffPresentationMode,
	styleDiffSummaryLine,
} from "./diff-presentation.ts";
import { splitWriteContentLines } from "./diff-text.ts";

/** `structuredPatch` hunk context line count: aligned with edit path and cc-tools `parseDiff`. */
const WRITE_DIFF_CONTEXT_LINES = 3;

/**
 * Join lines back into Myers input: normalize trailing newline so JsDiff doesn't treat
 * `"b\n"` and `"b"` as different lines (the line model uses split lines without trailing newlines).
 */
function joinWriteLines(lines: string[]): string {
	if (lines.length === 0) return "";
	const text = lines.join("\n");
	return text.endsWith("\n") ? text : `${text}\n`;
}

function pushWriteLineEntry(
	entries: ParsedDiffEntry[],
	lineKind: "context" | "remove" | "add",
	oldLineNumber: number | null,
	newLineNumber: number | null,
	content: string,
	hunkIndex: number,
): void {
	const marker = lineKind === "context" ? " " : lineKind === "remove" ? "-" : "+";
	entries.push({
		kind: "line",
		lineKind,
		oldLineNumber,
		newLineNumber,
		fallbackLineNumber: `${newLineNumber ?? oldLineNumber ?? ""}`,
		content,
		raw: `${marker}${content}`,
		hunkIndex,
	});
}

function buildWriteEntries(lines: string[]): ParsedDiffEntry[] {
	return lines.map((line, index) => ({
		kind: "line",
		lineKind: "add",
		oldLineNumber: null,
		newLineNumber: index + 1,
		fallbackLineNumber: `${index + 1}`,
		content: line,
		raw: `+${line}`,
		hunkIndex: 1,
	}));
}

/**
 * Overwrite diff: JsDiff Myers (`structuredPatch`, O(ND) linear memory) replaces the manual
 * O(N*M) full-matrix LCS. Adapted from cc-tools `parseDiff` (`context: 3`), taking line numbers from hunk headers.
 * When there are no hunks (identical content), emit all lines as context to preserve prior behavior (no "(empty file)").
 */
function buildWriteOverwriteEntries(oldLines: string[], newLines: string[]): ParsedDiffEntry[] {
	const patch = structuredPatch(
		"",
		"",
		joinWriteLines(oldLines),
		joinWriteLines(newLines),
		"",
		"",
		{
			context: WRITE_DIFF_CONTEXT_LINES,
		},
	);
	if (patch.hunks.length === 0) {
		return oldLines.map((line, index) => ({
			kind: "line",
			lineKind: "context",
			oldLineNumber: index + 1,
			newLineNumber: index + 1,
			fallbackLineNumber: `${index + 1}`,
			content: line,
			raw: ` ${line}`,
			hunkIndex: 1,
		}));
	}
	const entries: ParsedDiffEntry[] = [];
	patch.hunks.forEach((hunk, hunkOrdinal) => {
		const hunkIndex = hunkOrdinal + 1;
		if (hunkOrdinal > 0) {
			// Synthesize omission entry between hunks with hidden line count (cc-tools sep+gap idea):
			// skipped unchanged lines on the old side match standard unified diff semantics.
			const previous = patch.hunks[hunkOrdinal - 1]!;
			const gap = hunk.oldStart - (previous.oldStart + previous.oldLines);
			if (gap > 0) {
				entries.push({ kind: "omission", raw: `... ${gap} lines ...`, hunkIndex, gapLines: gap });
			}
		}
		let oldLineNumber = hunk.oldStart;
		let newLineNumber = hunk.newStart;
		for (const hunkLine of hunk.lines) {
			const marker = hunkLine[0];
			const content = hunkLine.slice(1);
			if (marker === "\\") continue; // "\ No newline at end of file"
			if (marker === " ") {
				pushWriteLineEntry(entries, "context", oldLineNumber, newLineNumber, content, hunkIndex);
				oldLineNumber++;
				newLineNumber++;
				continue;
			}
			if (marker === "-") {
				pushWriteLineEntry(entries, "remove", oldLineNumber, null, content, hunkIndex);
				oldLineNumber++;
				continue;
			}
			if (marker === "+") {
				pushWriteLineEntry(entries, "add", null, newLineNumber, content, hunkIndex);
				newLineNumber++;
				continue;
			}
			// Unknown marker: fall back to context so no lines are dropped.
			pushWriteLineEntry(entries, "context", oldLineNumber, newLineNumber, content, hunkIndex);
			oldLineNumber++;
			newLineNumber++;
		}
	});

	return entries;
}

interface WriteDiffData {
	entries: ParsedDiffEntry[];
	splitRows: SplitDiffRow[];
	inlineHighlights: WeakMap<DiffLineEntry, DiffSpan[]>;
	lineNumberWidth: number;
	stats: DiffStats;
	hunkCount: number;
}

interface WriteOverwriteGuard {
	previousLineCount: number;
	nextLineCount: number;
	/** Exact +A -R even when guarded (cheap `context: 0` recompute; undefined if over budget to show line counts only). */
	added?: number;
	removed?: number;
}

const MAX_WRITE_OVERWRITE_DIFF_LINES = 4000;
/** Total char cap across both sides (catches huge single lines too; Myers itself is linear memory, this protects rendering). */
const MAX_WRITE_OVERWRITE_DIFF_CHARS = 2_000_000;
/** Separate budget for guarded exact stats (`context: 0` Myers; pathological huge-D files fall back to line counts only). */
const MAX_GUARD_EXACT_STAT_LINES = 20000;
const MAX_GUARD_EXACT_STAT_CHARS = 1_000_000;

/** Exact added/removed counts for the guarded branch: low-budget `context: 0` recompute; undefined on error/limit. */
function tryExactOverwriteStats(
	previousLines: string[],
	nextLines: string[],
): { added: number; removed: number } | undefined {
	if (previousLines.length + nextLines.length > MAX_GUARD_EXACT_STAT_LINES) return undefined;
	let chars = 0;
	for (const lines of [previousLines, nextLines]) {
		for (const line of lines) {
			chars += line.length + 1;
			if (chars > MAX_GUARD_EXACT_STAT_CHARS) return undefined;
		}
	}
	try {
		const patch = structuredPatch(
			"",
			"",
			joinWriteLines(previousLines),
			joinWriteLines(nextLines),
			"",
			"",
			{ context: 0 },
		);
		let added = 0;
		let removed = 0;
		for (const hunk of patch.hunks) {
			for (const hunkLine of hunk.lines) {
				if (hunkLine[0] === "+") added++;
				else if (hunkLine[0] === "-") removed++;
			}
		}
		return { added, removed };
	} catch {
		return undefined;
	}
}

function buildApproximateWriteStats(
	lineCount: number,
	previousLineCount: number,
	hasComparablePrevious: boolean,
): DiffStats {
	const removed = hasComparablePrevious ? previousLineCount : 0;
	const added = lineCount;
	const hasContent = lineCount > 0 || removed > 0;
	return {
		added,
		removed,
		context: 0,
		hunks: hasContent ? 1 : 0,
		files: 1,
		lines: added + removed,
	};
}

function buildWriteDiffData(entries: ParsedDiffEntry[]): WriteDiffData {
	const splitRows = buildSplitRows(entries);
	const inlineHighlights = buildInlineHighlightMap(splitRows);
	const lineNumberWidth = getLineNumberWidth(entries);
	const hunkCount = entries.reduce((max, entry) => Math.max(max, entry.hunkIndex), 0);
	const stats = collectDiffStats(entries, hunkCount, 1);
	return {
		entries,
		splitRows,
		inlineHighlights,
		lineNumberWidth,
		stats,
		hunkCount,
	};
}

function resolveWriteOverwriteGuard(
	previousLines: string[],
	nextLines: string[],
): WriteOverwriteGuard | undefined {
	const previousLineCount = previousLines.length;
	const nextLineCount = nextLines.length;
	const withStats = (): WriteOverwriteGuard => {
		const exact = tryExactOverwriteStats(previousLines, nextLines);
		return exact
			? { previousLineCount, nextLineCount, added: exact.added, removed: exact.removed }
			: { previousLineCount, nextLineCount };
	};
	if (
		previousLineCount > MAX_WRITE_OVERWRITE_DIFF_LINES ||
		nextLineCount > MAX_WRITE_OVERWRITE_DIFF_LINES
	) {
		return withStats();
	}
	if (previousLineCount === 0 || nextLineCount === 0) {
		return undefined;
	}
	// Total char cap: single O(total chars) pass, stopping immediately on overflow.
	let chars = 0;
	for (const line of previousLines) {
		chars += line.length + 1;
		if (chars > MAX_WRITE_OVERWRITE_DIFF_CHARS) {
			return withStats();
		}
	}
	for (const line of nextLines) {
		chars += line.length + 1;
		if (chars > MAX_WRITE_OVERWRITE_DIFF_CHARS) {
			return withStats();
		}
	}
	return undefined;
}

function buildWriteOverwriteGuardText(guard: WriteOverwriteGuard, width: number): string {
	const safeWidth = normalizeDiffRenderWidth(width);
	if (safeWidth === 0) {
		return "";
	}

	const statsPart =
		guard.added !== undefined && guard.removed !== undefined
			? `+${guard.added} -${guard.removed} · `
			: "";
	const candidates = [
		`⎿ overwrite diff omitted (${statsPart}${guard.previousLineCount} → ${guard.nextLineCount} lines)`,
		`⎿ overwrite diff omitted (${guard.previousLineCount}→${guard.nextLineCount})`,
		"⎿ overwrite diff omitted",
		"diff omitted",
		"…",
	];
	for (const candidate of candidates) {
		if (visibleWidth(candidate) <= safeWidth) {
			return candidate;
		}
	}
	return truncateToWidth(candidates[candidates.length - 1] ?? "", safeWidth, "");
}

function renderWriteOverwriteGuardRows(
	guard: WriteOverwriteGuard,
	width: number,
	theme: DiffTheme,
): string[] {
	return renderSingleDiffRow(buildWriteOverwriteGuardText(guard, width), "warning", width, theme);
}

/** Folded write with `writeDiffCollapsedLines: 0`: `⎿ +A -D · created · click to show more`. */
function renderWriteCollapsedHintLine(
	wasOverwrite: boolean,
	width: number,
	theme: DiffTheme,
	hovered: boolean,
	headerLabel?: string,
	stats?: { added: number; removed: number },
): string[] {
	const safeWidth = normalizeDiffRenderWidth(width);
	if (safeWidth === 0) {
		return [""];
	}
	const actionLabel = headerLabel?.trim() || (wasOverwrite ? "overwritten" : "created");
	const clickLabel = showMoreHintText();
	const counts = stats ? `+${stats.added} -${stats.removed}` : "";
	const candidates = stats
		? [
				`⎿ ${counts} · ${actionLabel} · ${clickLabel}`,
				`⎿ ${counts} · ${clickLabel}`,
				`⎿ ${counts} · ${actionLabel}`,
				`⎿ ${counts}`,
				`⎿ ${actionLabel} · ${clickLabel}`,
				`⎿ ${actionLabel}`,
				actionLabel,
				"…",
			]
		: [`⎿ ${actionLabel} · ${clickLabel}`, `⎿ ${actionLabel}`, actionLabel, "…"];
	let text = candidates[candidates.length - 1] ?? "…";
	for (const candidate of candidates) {
		if (visibleWidth(candidate) <= safeWidth) {
			text = candidate;
			break;
		}
	}
	if (visibleWidth(text) > safeWidth) {
		text = truncateToWidth(text, safeWidth, "");
	}
	const styled = styleDiffSummaryLine(text, stats, clickLabel, theme, hovered);
	return [clampDiffLineToWidth(styled, safeWidth)];
}

/**
 * When collapsed with 0 preview lines, counts are shown on the body line (`⎿ +A -D · created · click to show more`),
 * so the title omits them. Shared by compact and default write title formatting.
 */
export function writeStatsInCollapsedBody(
	expanded: boolean,
	display: Pick<ToolDisplayConfig, "writeDiffCollapsedLines">,
): boolean {
	return !expanded && resolveWriteCollapsedLimit(display) === 0;
}

/**
 * Write change line counts (for compact single-line): reuses the current write diff algorithm.
 * New file = all new lines added; overwrite = exact LCS count.
 * Returns undefined when content is not a string, metadata is missing, or matrix budget is exceeded (omits counts).
 */
export function countWriteDiffStats(
	content: string | undefined,
	previousContent: string | undefined,
	fileExistedBeforeWrite: boolean | undefined,
): { added: number; removed: number } | undefined {
	if (typeof content !== "string" || fileExistedBeforeWrite === undefined) return undefined;
	const lines = splitWriteContentLines(sanitizeToolResultText(content));
	if (fileExistedBeforeWrite === false) return { added: lines.length, removed: 0 };
	if (typeof previousContent !== "string") return undefined;
	const previousLines = splitWriteContentLines(sanitizeToolResultText(previousContent));
	if (previousLines.length === 0 || lines.length === 0) {
		return { added: lines.length, removed: previousLines.length };
	}
	if (
		previousLines.length > MAX_WRITE_OVERWRITE_DIFF_LINES ||
		lines.length > MAX_WRITE_OVERWRITE_DIFF_LINES
	) {
		return undefined;
	}
	const patch = structuredPatch(
		"",
		"",
		joinWriteLines(previousLines),
		joinWriteLines(lines),
		"",
		"",
		{
			context: 0,
		},
	);
	let added = 0;
	let removed = 0;
	for (const hunk of patch.hunks) {
		for (const hunkLine of hunk.lines) {
			if (hunkLine[0] === "+") added++;
			else if (hunkLine[0] === "-") removed++;
		}
	}
	return { added, removed };
}

/** Streaming head preview line count (collapsed): ignores `writeDiffCollapsedLines` while pending so writing remains visible. */
export const STREAMING_WRITE_PREVIEW_LINES = 6;
/** Streaming head preview line count (expanded). */
export const STREAMING_WRITE_PREVIEW_LINES_EXPANDED = 20;

export interface StreamingWritePreview {
	head: string;
	rows: string[];
}

/**
 * Lightweight preview while `write` args are streaming: first N lines of incoming raw text
 * (neutral gutter, no diff). Diffing incomplete content is meaningless; splitting only the
 * prefix is cheap even on large files and updates on every chunk without Myers/fingerprinting/debounce.
 * Returns undefined when no visible lines exist so caller falls back to Pending row.
 * Frame matches unified diff (`▌ N │ content`) in neutral color, transitioning naturally to red/green on settle.
 */
export function buildStreamingWritePreview(
	content: string,
	width: number,
	theme: DiffTheme,
	timing: string,
	lead: string,
	maxLines: number = STREAMING_WRITE_PREVIEW_LINES,
): StreamingWritePreview | undefined {
	const safeWidth = normalizeDiffRenderWidth(width);
	if (safeWidth === 0 || typeof content !== "string") return undefined;
	const lines = splitWriteContentLines(sanitizeToolResultText(content));
	if (lines.length === 0 || !lines.some((line) => line.trim())) return undefined;
	const total = lines.length;
	// Pin the head: always show the first N lines and only grow downward without rewriting — flicker-free.
	// Even on fast streams, only the `more` count rises as lines appear one by one.
	const shown = lines.slice(0, Math.max(1, maxLines));
	const numberWidth = Math.max(2, String(total).length);
	const rows = shown.map((line, index) => {
		const number = String(index + 1).padStart(numberWidth, " ");
		return clampDiffLineToWidth(
			`${theme.fg("dim", "▌")} ${theme.fg("dim", number)} ${theme.fg("dim", "│")} ${line}`,
			safeWidth,
		);
	});
	if (total > shown.length) {
		rows.push(
			clampDiffLineToWidth(theme.fg("muted", `… +${total - shown.length} more lines`), safeWidth),
		);
	}
	return {
		head: clampDiffLineToWidth(
			theme.fg("muted", `${lead} Writing ${total} lines…${timing}`),
			safeWidth,
		),
		rows,
	};
}

export function renderWriteDiffResult(
	content: string | undefined,
	options: DiffRenderOptions,
	config: DisplayConfigInput,
	theme: DiffTheme,
	fallbackText: string,
): Component {
	const safeFallbackText = sanitizeToolResultText(fallbackText);
	if (typeof content !== "string") {
		if (!safeFallbackText.trim()) {
			return new Text(theme.fg("muted", "⎿ write completed"), 0, 0);
		}
		return new Text(theme.fg("toolOutput", safeFallbackText), 0, 0);
	}

	const filePath = options.filePath?.trim() || "(unknown path)";
	const lines = splitWriteContentLines(sanitizeToolResultText(content));
	const previousLines =
		typeof options.previousContent === "string"
			? splitWriteContentLines(sanitizeToolResultText(options.previousContent))
			: [];
	const hasComparablePrevious =
		options.fileExistedBeforeWrite === true && typeof options.previousContent === "string";
	const approximateStats = buildApproximateWriteStats(
		lines.length,
		previousLines.length,
		hasComparablePrevious,
	);
	const palette = resolveDiffPalette(theme);
	// Keep the panel transparent; changed rows and inline spans retain their own highlights.
	const containerBgAnsi = undefined;
	const language = resolveLanguageFromPath(filePath);
	const cache = createDiffRenderCache();
	let highlightLine: CodeLineHighlighter | undefined;
	let detailedData: WriteDiffData | undefined;

	function getDetailedData(): WriteDiffData {
		if (detailedData) {
			return detailedData;
		}
		const entries = hasComparablePrevious
			? buildWriteOverwriteEntries(previousLines, lines)
			: buildWriteEntries(lines);
		detailedData = buildWriteDiffData(entries);
		highlightLine = createCodeLineHighlighter(language, theme, entries, () => {
			cache.invalidate();
			options.invalidate?.();
		});
		return detailedData;
	}

	let renderAll = options.renderAll === true;

	return {
		[RICH_DIFF_COMPONENT]: true,
		/** Second click in expanded view: lift the 2000-line safety cap. */
		showAll(): boolean {
			if (!options.expanded || renderAll) return false;
			renderAll = true;
			cache.invalidate();
			options.onShowAll?.();
			options.invalidate?.();
			return true;
		},
		/** Whether expanded safety cap still applies (mouse layer exposes the second-click target from this). */
		isCapped(): boolean {
			return options.expanded === true && !renderAll;
		},
		/** Mouse layer offers expand target only on genuine remainder rows. */
		isCollapsedHintLine(plainLine: string): boolean {
			const hint = cache.getHintLine();
			return hint !== undefined && normalizeCollapsedHintLine(plainLine) === hint;
		},
		/** Body line carries +A -D when collapsed with 0 preview lines; title omits duplicate counts. */
		bodyShowsStats(): boolean {
			return writeStatsInCollapsedBody(options.expanded, resolveLiveDisplayConfig(config));
		},
		render(width: number): string[] {
			// Live config: panel can change indicator/wrap/limits after this component is created.
			const live = resolveLiveDisplayConfig(config);
			const wordWrap = live.diffWordWrap;
			const indicatorMode = resolveDiffIndicatorMode(live);
			const configKey = `${displayConfigCacheKey(live)}:${renderAll ? "all" : "cap"}`;
			const safeWidth = normalizeDiffRenderWidth(width);
			const resolvedMode = resolveDiffPresentationMode(
				live,
				safeWidth,
				canRenderSplitLayout(safeWidth),
			);
			const mode: DiffPresentationMode = hasComparablePrevious
				? resolvedMode
				: resolvedMode === "split"
					? "unified"
					: resolvedMode;
			const hovered = options.isHovered?.() ?? false;
			const cached = cache.get(safeWidth, options.expanded, mode, configKey, hovered);
			if (cached) {
				return cached;
			}

			const writeCollapsedLimit = resolveWriteCollapsedLimit(live);
			const statsOnlyCollapsed = !options.expanded && writeCollapsedLimit === 0;
			if (statsOnlyCollapsed) {
				const hintLines = renderWriteCollapsedHintLine(
					options.fileExistedBeforeWrite === true,
					safeWidth,
					theme,
					hovered,
					options.headerLabel,
					countWriteDiffStats(content, options.previousContent, options.fileExistedBeforeWrite),
				);
				const previewRows: string[] = [];
				if (live.diffCollapsedPreviewLines !== 0 && mode !== "summary") {
					let previewEntries: ParsedDiffEntry[] | undefined;
					if (options.fileExistedBeforeWrite !== true) {
						previewEntries = buildWriteEntries(lines);
					} else if (
						hasComparablePrevious &&
						previousLines.length + lines.length <= MAX_WRITE_OVERWRITE_DIFF_LINES
					) {
						previewEntries = buildWriteOverwriteEntries(previousLines, lines);
					}
					if (previewEntries) {
						const preview = renderCollapsedPreview(
							selectCollapsedPreviewEntries(previewEntries, live.diffCollapsedPreviewLines),
							{
								width: safeWidth,
								theme,
								indicatorMode,
								lineNumberWidth: getLineNumberWidth(previewEntries, false),
							},
						);
						previewRows.push(...preview.map((row) => row.text));
					}
				}
				return cache.set(
					safeWidth,
					options.expanded,
					mode,
					configKey,
					hovered,
					clampDiffLinesToWidth([...hintLines, ...previewRows], safeWidth),
					normalizeCollapsedHintLine(hintLines[0]),
				);
			}

			const header = renderWriteHeader(
				options.fileExistedBeforeWrite === true,
				safeWidth,
				theme,
				options.headerLabel,
			);
			// Circuit breaker: line/char cap (Myers uses linear memory; this protects rendering).
			const overwriteGuard = hasComparablePrevious
				? resolveWriteOverwriteGuard(previousLines, lines)
				: undefined;
			if (overwriteGuard) {
				return cache.set(
					safeWidth,
					options.expanded,
					mode,
					configKey,
					hovered,
					clampDiffLinesToWidth(
						[header, ...renderWriteOverwriteGuardRows(overwriteGuard, safeWidth, theme)],
						safeWidth,
					),
				);
			}

			if (mode === "summary") {
				const summaryRows =
					approximateStats.lines === 0
						? [header]
						: [
								header,
								...renderSingleDiffRow(
									buildDiffSummaryText(approximateStats, safeWidth),
									"toolOutput",
									safeWidth,
									theme,
								),
							];
				return cache.set(
					safeWidth,
					options.expanded,
					mode,
					configKey,
					hovered,
					clampDiffLinesToWidth(summaryRows, safeWidth),
				);
			}

			const data = getDetailedData();
			const displayLimit = resolveDiffDisplayLimit(
				options.expanded,
				writeCollapsedLimit,
				renderAll,
			);
			const processBudget = resolveDiffProcessBudget(displayLimit, wordWrap);
			const entryBudget = takeEntriesForLineBudget(data.entries, processBudget);
			const splitBudget = takeSplitRowsForBudget(data.splitRows, processBudget);
			const inlineHighlights =
				splitBudget.processedRows < splitBudget.totalRows
					? buildInlineHighlightMap(splitBudget.rows)
					: data.inlineHighlights;
			const renderCtx: DiffRenderContext = {
				width: safeWidth,
				theme,
				inlineHighlights,
				palette,
				highlightLine: highlightLine!,
				containerBgAnsi,
				wordWrap,
				indicatorMode,
				showHashlineAnchors: false,
			};
			const bodyRows: RenderedRow[] =
				entryBudget.entries.length === 0
					? [{ text: theme.fg("muted", "(empty file)"), hunkIndex: null }]
					: mode === "split"
						? renderSplit(splitBudget.rows, renderCtx, data.lineNumberWidth)
						: mode === "compact"
							? renderCompact(entryBudget.entries, renderCtx)
							: renderUnified(entryBudget.entries, renderCtx, data.lineNumberWidth);
			const unprocessedLogicalRows =
				mode === "split"
					? Math.max(0, splitBudget.totalRows - splitBudget.processedRows)
					: Math.max(0, entryBudget.totalLineEntries - entryBudget.processedLineEntries);

			const bodyWithLimit = applyLineLimit(
				bodyRows,
				safeWidth,
				options.expanded,
				writeCollapsedLimit,
				data.hunkCount,
				theme,
				unprocessedLogicalRows,
				hovered,
				renderAll,
			);
			const frame = renderDiffFrameLine(safeWidth, theme);
			const renderedLines =
				mode === "unified"
					? [header, frame, ...bodyWithLimit.lines, frame]
					: [header, ...bodyWithLimit.lines];
			const finalLines = clampDiffLinesToWidth(renderedLines, safeWidth);
			return cache.set(
				safeWidth,
				options.expanded,
				mode,
				configKey,
				hovered,
				finalLines,
				normalizeCollapsedHintLine(bodyWithLimit.hintLine),
			);
		},
		invalidate: cache.invalidate,
	} as Component;
}
