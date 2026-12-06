import type { EditToolDetails } from "@earendil-works/pi-coding-agent";
import { type Component, Text, visibleWidth } from "@earendil-works/pi-tui";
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
import { renderDiffFrameLine, renderHeaderRows, renderSingleDiffRow } from "./diff-header.ts";
import { createCodeLineHighlighter, resolveLanguageFromPath } from "./diff-highlight.ts";
import { buildInlineHighlightMap, buildSplitRows } from "./diff-inline.ts";
import {
	canRenderSplitLayout,
	type DiffRenderContext,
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
	shouldAutoCollapseEdit,
	takeEntriesForLineBudget,
	takeSplitRowsForBudget,
} from "./diff-limits.ts";
import { type DiffTheme, resolveDiffPalette } from "./diff-palette.ts";
import {
	getLineNumberWidth,
	type ParsedDiff,
	type ParsedDiffEntry,
	parseDiff,
} from "./diff-parse.ts";
import {
	buildDiffSummaryText,
	normalizeDiffRenderWidth,
	resolveDiffPresentationMode,
	styleDiffSummaryLine,
} from "./diff-presentation.ts";

function safeGetDiff(details: unknown): string {
	if (!details || typeof details !== "object") {
		return "";
	}
	const typed = details as Partial<EditToolDetails>;
	return typeof typed.diff === "string" ? typed.diff : "";
}

// Pi appends an omission marker after final context to say the file continues.
// It does not separate visible diff regions, so keep only omissions before a rendered line.
function omitTerminalOmissions(entries: ParsedDiffEntry[]): ParsedDiffEntry[] {
	let lastLineIndex = -1;
	for (let index = entries.length - 1; index >= 0; index--) {
		if (entries[index]?.kind === "line") {
			lastLineIndex = index;
			break;
		}
	}

	return entries.filter((entry, index) => entry.kind !== "omission" || index < lastLineIndex);
}

/**
 * Edit change line counts (for compact single-line `(+A -D)`): reuses existing parser,
 * excluding diff file headers. Returns undefined when diff is missing or unparseable so
 * unknown states aren't misreported as zero changes.
 */
export function countEditDiffStats(
	details: unknown,
): { added: number; removed: number } | undefined {
	const diffText = sanitizeToolResultText(safeGetDiff(details));
	if (!diffText.trim()) return undefined;
	try {
		const parsed = parseDiff(diffText);
		return { added: parsed.stats.added, removed: parsed.stats.removed };
	} catch {
		return undefined;
	}
}

/** Keep counts in the result row: the default-mode edit title does not include them. */
function renderEditCollapsedSummaryLine(
	stats: ParsedDiff["stats"],
	width: number,
	theme: DiffTheme,
	hovered: boolean,
): string {
	const counts = `+${stats.added} -${stats.removed}`;
	const hint = showMoreHintText();
	const candidates = [
		`⎿ ${counts} · ${hint}`,
		`${counts} · ${hint}`,
		`⎿ ${counts}`,
		counts,
		"diff",
		"…",
	];
	const text = candidates.find((candidate) => visibleWidth(candidate) <= width) ?? "";
	return clampDiffLineToWidth(styleDiffSummaryLine(text, stats, hint, theme, hovered), width);
}

export function renderEditDiffResult(
	details: unknown,
	options: DiffRenderOptions,
	config: DisplayConfigInput,
	theme: DiffTheme,
	fallbackText: string,
): Component {
	const diffText = sanitizeToolResultText(safeGetDiff(details));
	const safeFallbackText = sanitizeToolResultText(fallbackText);
	if (!diffText.trim()) {
		if (!safeFallbackText.trim()) {
			return new Text(theme.fg("muted", "⎿ edit completed (no diff payload)"), 0, 0);
		}
		return new Text(theme.fg("toolOutput", safeFallbackText), 0, 0);
	}

	let parsed: ParsedDiff;
	try {
		parsed = parseDiff(diffText);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return new Text(theme.fg("warning", `⎿ unable to render diff: ${message}`), 0, 0);
	}

	const renderEntries = omitTerminalOmissions(parsed.entries);
	if (renderEntries.length === 0) {
		return new Text(theme.fg("muted", "⎿ no diff data"), 0, 0);
	}

	const palette = resolveDiffPalette(theme);
	// Rich diffs use ccstyle's self shell. Keep the panel transparent so the
	// separator cannot leak toolSuccessBg across the entire new column.
	const containerBgAnsi = undefined;
	const language = resolveLanguageFromPath(options.filePath);
	const cache = createDiffRenderCache();
	// Summary-only previews need parsed counts, not split rows or syntax highlighting.
	// Keep detailed data lazy so a live setting change can still reveal the same diff.
	function buildDetailedData() {
		const showHashlineAnchors =
			options.expanded === true &&
			renderEntries.some((entry) => entry.kind === "line" && !!entry.hashlineAnchorContent);
		return {
			splitRows: buildSplitRows(renderEntries),
			showHashlineAnchors,
			lineNumberWidth: getLineNumberWidth(renderEntries, showHashlineAnchors),
			highlightLine: createCodeLineHighlighter(language, theme, renderEntries, () => {
				cache.invalidate();
				options.invalidate?.();
			}),
		};
	}
	let detailedData: ReturnType<typeof buildDetailedData> | undefined;
	let renderAll = options.renderAll === true;
	let collapsedLineNumberWidth: number | undefined;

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
		/** Only the current summary/remainder row is an expand target, never diff body text. */
		isCollapsedHintLine(plainLine: string): boolean {
			const hint = cache.getHintLine();
			return hint !== undefined && normalizeCollapsedHintLine(plainLine) === hint;
		},
		/** First body line (diff header / 0-line summary) already carries +A -D; title omits duplicate counts. */
		bodyShowsStats(): boolean {
			return true;
		},
		render(width: number): string[] {
			// Live config: panel can change indicator/wrap/limits after this component is created.
			const live = resolveLiveDisplayConfig(config);
			const wordWrap = live.diffWordWrap;
			const indicatorMode = resolveDiffIndicatorMode(live);
			const configKey = `${displayConfigCacheKey(live)}:${renderAll ? "all" : "cap"}`;
			const safeWidth = normalizeDiffRenderWidth(width);
			const mode = resolveDiffPresentationMode(live, safeWidth, canRenderSplitLayout(safeWidth));
			const hovered = options.isHovered?.() ?? false;
			const cached = cache.get(safeWidth, options.expanded, mode, configKey, hovered);
			if (cached) {
				return cached;
			}

			// Like write's zero-line preview, handle this before the normal body limiter.
			// Large `auto` diffs share the same summary row; small diffs render full body.
			const autoCollapsed =
				!options.expanded &&
				live.editDiffCollapsedLines === "auto" &&
				shouldAutoCollapseEdit(parsed.stats);
			if (!options.expanded && (live.editDiffCollapsedLines === 0 || autoCollapsed)) {
				const summary = renderEditCollapsedSummaryLine(parsed.stats, safeWidth, theme, hovered);
				const previewRows: string[] = [];
				if (live.diffCollapsedPreviewLines !== 0 && mode !== "summary") {
					collapsedLineNumberWidth ??= getLineNumberWidth(renderEntries, false);
					const preview = renderCollapsedPreview(
						selectCollapsedPreviewEntries(renderEntries, live.diffCollapsedPreviewLines),
						{
							width: safeWidth,
							theme,
							indicatorMode,
							lineNumberWidth: collapsedLineNumberWidth,
						},
					);
					previewRows.push(...preview.map((row) => row.text));
				}
				return cache.set(
					safeWidth,
					options.expanded,
					mode,
					configKey,
					hovered,
					clampDiffLinesToWidth([summary, ...previewRows], safeWidth),
					normalizeCollapsedHintLine(summary),
				);
			}

			if (mode === "summary") {
				return cache.set(
					safeWidth,
					options.expanded,
					mode,
					configKey,
					hovered,
					clampDiffLinesToWidth(
						renderSingleDiffRow(
							buildDiffSummaryText(parsed.stats, safeWidth),
							"toolOutput",
							safeWidth,
							theme,
						),
						safeWidth,
					),
				);
			}

			if (!detailedData) detailedData = buildDetailedData();
			const { splitRows, showHashlineAnchors, lineNumberWidth, highlightLine } = detailedData;
			const headerRows = renderHeaderRows(parsed.stats, mode, safeWidth, theme);
			const displayLimit = resolveDiffDisplayLimit(
				options.expanded,
				live.editDiffCollapsedLines,
				renderAll,
			);
			const processBudget = resolveDiffProcessBudget(displayLimit, wordWrap);
			// Only highlight/render a prefix that can fill the display limit; full-diff
			// LCS + syntax highlight on thousands of hidden lines is pure waste when collapsed.
			const entryBudget = takeEntriesForLineBudget(renderEntries, processBudget);
			const splitBudget = takeSplitRowsForBudget(splitRows, processBudget);
			const inlineHighlights = buildInlineHighlightMap(splitBudget.rows);
			const renderCtx: DiffRenderContext = {
				width: safeWidth,
				theme,
				inlineHighlights,
				palette,
				highlightLine,
				containerBgAnsi,
				wordWrap,
				indicatorMode,
				showHashlineAnchors,
			};
			const bodyRows =
				mode === "split"
					? renderSplit(splitBudget.rows, renderCtx, lineNumberWidth)
					: mode === "compact"
						? renderCompact(entryBudget.entries, renderCtx)
						: renderUnified(entryBudget.entries, renderCtx, lineNumberWidth);
			const unprocessedLogicalRows =
				mode === "split"
					? Math.max(0, splitBudget.totalRows - splitBudget.processedRows)
					: Math.max(0, entryBudget.totalLineEntries - entryBudget.processedLineEntries);
			const bodyWithLimit = applyLineLimit(
				bodyRows,
				safeWidth,
				options.expanded,
				live.editDiffCollapsedLines,
				parsed.stats.hunks,
				theme,
				unprocessedLogicalRows,
				hovered,
				renderAll,
			);
			const frame = renderDiffFrameLine(safeWidth, theme);
			const renderedLines =
				mode === "unified"
					? [...headerRows.map((row) => row.text), frame, ...bodyWithLimit.lines, frame]
					: [...headerRows.map((row) => row.text), ...bodyWithLimit.lines];

			const clampedLines = clampDiffLinesToWidth(renderedLines, safeWidth);
			return cache.set(
				safeWidth,
				options.expanded,
				mode,
				configKey,
				hovered,
				clampedLines,
				normalizeCollapsedHintLine(bodyWithLimit.hintLine),
			);
		},
		invalidate: cache.invalidate,
	} as Component;
}
