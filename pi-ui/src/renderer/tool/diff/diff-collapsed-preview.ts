/**
 * "Quick glance" preview for collapsed diffs.
 *
 * When a large diff collapses to just `+42 -7 · click to show more`, the user has
 * to expand first just to see whether the change looks right. Take 1 line of context
 * before the change plus N lines, rendered with the same line numbers, backgrounds,
 * and indicator bar as expanded mode, but skip Shiki (the whole point of collapsing
 * is to avoid full highlighting).
 */
import {
	COLLAPSED_PREVIEW_MIXED_LINES,
	COLLAPSED_PREVIEW_PURE_LINES,
	type DiffCollapsedPreviewLines,
	type DiffIndicatorMode,
} from "../../../config/config.ts";
import { buildInlineHighlightMap, buildSplitRows } from "./diff-inline.ts";
import type { RenderedRow } from "./diff-layout.ts";
import { renderUnified } from "./diff-layout.ts";
import { type DiffTheme, resolveDiffPalette } from "./diff-palette.ts";
import { type DiffLineEntry, getLineNumberWidth, type ParsedDiffEntry } from "./diff-parse.ts";
import { normalizeDiffRenderWidth } from "./diff-presentation.ts";

/**
 * Pick the largest change block for preview rather than the first block.
 *
 * Appending at EOF often diffs the trailing `}` as `-}` / `+}` first, with the real
 * additions later; overwrites can also start with a tiny rename like `const x` -> `export const x`.
 * Taking only the first block wastes the preview budget on noise, so pick the largest block first.
 *
 * Line count: under `auto`, pure add/remove uses at most 3 lines and mixed uses at most 5,
 * allocated proportionally by remove/add count (so 1 removal + 27 additions gives the budget
 * to additions instead of the single removal). Includes 1 non-empty context line when room permits.
 */
export function selectCollapsedPreviewEntries(
	entries: ParsedDiffEntry[],
	maxLines: DiffCollapsedPreviewLines,
): DiffLineEntry[] {
	if (maxLines === 0) return [];
	const blocks = collectChangeBlocks(entries);
	if (blocks.length === 0) {
		const fallback = maxLines === "auto" ? COLLAPSED_PREVIEW_PURE_LINES : maxLines;
		return entries
			.filter((entry): entry is DiffLineEntry => entry.kind === "line")
			.slice(0, fallback);
	}

	let block = blocks[0]!;
	for (const candidate of blocks) {
		if (candidate.length > block.length) block = candidate;
	}

	const removals = block.filter((entry) => entry.lineKind === "remove");
	const adds = block.filter((entry) => entry.lineKind === "add");
	// Lines identical on both sides (`-}` / `+}` at EOF) are pure noise; blank lines also shouldn't consume preview slots.
	const removalContents = new Set(removals.map((entry) => entry.content));
	const addContents = new Set(adds.map((entry) => entry.content));
	const meaningfulRemovals = removals.filter(
		(entry) => entry.content.trim() !== "" && !addContents.has(entry.content),
	);
	const meaningfulAdds = adds.filter(
		(entry) => entry.content.trim() !== "" && !removalContents.has(entry.content),
	);
	const hasMeaningful = meaningfulRemovals.length + meaningfulAdds.length > 0;
	const previewRemovals = hasMeaningful ? meaningfulRemovals : removals;
	const previewAdds = hasMeaningful ? meaningfulAdds : adds;
	const contentCount = previewRemovals.length + previewAdds.length;
	const limit =
		maxLines === "auto"
			? meaningfulRemovals.length > 0 && meaningfulAdds.length > 0
				? COLLAPSED_PREVIEW_MIXED_LINES
				: COLLAPSED_PREVIEW_PURE_LINES
			: maxLines;
	if (limit <= 0) return [];

	const blockStart = entries.indexOf(block[0]!);
	let contextBefore: DiffLineEntry | undefined;
	for (let index = blockStart - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.kind !== "line") break;
		if (entry.lineKind === "context" && entry.content.trim() !== "") {
			contextBefore = entry;
			break;
		}
	}

	// Omit context when content fills the budget; otherwise reserve 1 line for the preceding anchor line.
	const withContext = contextBefore !== undefined && contentCount < limit;
	const budget = Math.max(0, limit - (withContext ? 1 : 0));
	if (contentCount <= budget) {
		const preview = block.filter(
			(entry) => previewRemovals.includes(entry) || previewAdds.includes(entry),
		);
		return withContext && contextBefore ? [contextBefore, ...preview] : preview;
	}

	let removalQuota = Math.min(
		previewRemovals.length,
		Math.floor((budget * previewRemovals.length) / contentCount),
	);
	let addQuota = Math.min(previewAdds.length, budget - removalQuota);
	// When one side is shorter than its quota, give the leftover slots to the other side.
	if (removalQuota + addQuota < budget) {
		removalQuota += Math.min(
			previewRemovals.length - removalQuota,
			budget - removalQuota - addQuota,
		);
	}
	if (removalQuota + addQuota < budget) {
		addQuota += Math.min(previewAdds.length - addQuota, budget - removalQuota - addQuota);
	}

	const chosen = new Set<DiffLineEntry>([
		...previewRemovals.slice(0, removalQuota),
		...previewAdds.slice(0, addQuota),
	]);
	const preview = block.filter((entry) => chosen.has(entry));
	return withContext && contextBefore ? [contextBefore, ...preview] : preview;
}

/** Consecutive non-context lines form one change block; omissions/meta also split blocks to avoid joining across hunks. */
function collectChangeBlocks(entries: ParsedDiffEntry[]): DiffLineEntry[][] {
	const blocks: DiffLineEntry[][] = [];
	let current: DiffLineEntry[] = [];
	const flush = () => {
		if (current.length > 0) {
			blocks.push(current);
			current = [];
		}
	};
	for (const entry of entries) {
		if (entry.kind === "line") {
			if (entry.lineKind === "context") flush();
			else current.push(entry);
		} else {
			flush();
		}
	}
	flush();
	return blocks;
}

export function renderCollapsedPreview(
	entries: DiffLineEntry[],
	options: {
		width: number;
		theme: DiffTheme;
		indicatorMode: DiffIndicatorMode;
		/** Shared line-number column width with expanded view so indent doesn't jump on expand. */
		lineNumberWidth?: number;
	},
): RenderedRow[] {
	const width = normalizeDiffRenderWidth(options.width);
	if (width === 0 || entries.length === 0) return [];
	const splitRows = buildSplitRows(entries);
	return renderUnified(
		entries,
		{
			width,
			theme: options.theme,
			inlineHighlights: buildInlineHighlightMap(splitRows),
			palette: resolveDiffPalette(options.theme),
			// Skip Shiki in preview: saves a full highlight pass when only +/- needs to stand out.
			highlightLine: (line) => line,
			containerBgAnsi: undefined,
			// Collapsed preview is fixed 1 line per entry: wrapping one long line could blow a 3-line
			// preview into a dozen rows and push other content off screen; expand to read full lines.
			wordWrap: false,
			indicatorMode: options.indicatorMode,
			showHashlineAnchors: false,
		},
		options.lineNumberWidth ?? getLineNumberWidth(entries, false),
	);
}
