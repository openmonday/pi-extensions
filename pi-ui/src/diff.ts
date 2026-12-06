/**
 * Unified diff rendering for `edit` / `write` results.
 *
 * Pi's `edit` details carry a display-oriented diff (`-12 old`, `+12 new`, `   ...`) and a
 * standard `patch`; `write` carries the new content. Both are normalized into one row model and
 * rendered as a unified diff — no split view, no side-by-side alignment, no word-level inline
 * highlighting. Syntax color comes from Pi's own `highlightCode` / `getLanguageFromPath`.
 */

import { getLanguageFromPath, highlightCode } from "@earendil-works/pi-coding-agent";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export type DiffRowKind = "add" | "remove" | "context" | "meta";

export type DiffRow = {
	kind: DiffRowKind;
	/** Source line number when the diff carries one. */
	lineNumber: number | null;
	content: string;
};

export type DiffSummary = { added: number; removed: number };

/** `+12 text`, `-12 text`, ` 12 text`, `   ...` and plain `@@` / `+++` headers. */
const PI_ROW = /^([+\- ])\s*(\d+)?\s?\|?(.*)$/;

function classify(prefix: string): DiffRowKind {
	if (prefix === "+") return "add";
	if (prefix === "-") return "remove";
	return "context";
}

/**
 * Parse Pi's display diff. Rows that do not carry a `+`/`-`/space prefix (file headers, hunks)
 * become `meta` rows; `...` omissions are dropped so the diff stays contiguous.
 */
export function parseDiff(diff: string): DiffRow[] {
	const rows: DiffRow[] = [];
	for (const raw of diff.split("\n")) {
		if (!raw) continue;
		if (/^\s*\.\.\.\s*$/.test(raw)) continue;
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
	return rows;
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

/** Columns for `number`, sign and the two spaces around them. */
const GUTTER = 2;

function numberColumnWidth(rows: readonly DiffRow[]): number {
	let widest = 0;
	for (const row of rows) {
		if (row.lineNumber === null) continue;
		widest = Math.max(widest, String(row.lineNumber).length);
	}
	return widest;
}

function sign(kind: DiffRowKind): string {
	if (kind === "add") return "+";
	if (kind === "remove") return "-";
	return " ";
}

function paintRow(row: DiffRow, text: string, theme: Theme): string {
	if (row.kind === "add") return theme.fg("success", text);
	if (row.kind === "remove") return theme.fg("error", text);
	if (row.kind === "meta") return theme.fg("muted", text);
	return theme.fg("dim", text);
}

/**
 * Render rows as unified diff lines within `width`. `filePath` selects the highlight language;
 * when it is unknown the diff stays plain, which is the common case for comments and prose.
 */
export function renderDiffRows(
	rows: readonly DiffRow[],
	width: number,
	filePath: string | undefined,
	theme: Theme,
): string[] {
	if (rows.length === 0) return [];
	const language = filePath ? getLanguageFromPath(filePath) : undefined;
	const numberWidth = numberColumnWidth(rows);

	// Highlight the added contents as one block so multi-line tokens stay correct.
	const addedRows = rows.filter((row) => row.kind === "add");
	let highlightedAdds: string[] = [];
	if (language && addedRows.length > 0) {
		try {
			highlightedAdds = highlightCode(addedRows.map((row) => row.content).join("\n"), language);
		} catch {
			highlightedAdds = [];
		}
	}
	let addIndex = 0;

	const lines: string[] = [];
	for (const row of rows) {
		if (row.kind === "meta") {
			lines.push(truncateToWidth(theme.fg("muted", row.content), width, "…"));
			continue;
		}
		const number = row.lineNumber === null ? " ".repeat(numberWidth) : String(row.lineNumber).padStart(numberWidth);
		const body = row.kind === "add" && highlightedAdds.length > 0
			? (highlightedAdds[addIndex++] ?? row.content)
			: row.content;
		const prefix = theme.fg("dim", `${number} ${sign(row.kind)} `);
		const budget = Math.max(1, width - visibleWidth(prefix));
		lines.push(prefix + paintRow(row, truncateToWidth(body, budget, "…"), theme));
	}
	return lines;
}

/** `3 added, 1 removed` — omitted when the diff is empty. */
export function formatSummary(summary: DiffSummary): string | undefined {
	const parts: string[] = [];
	if (summary.added > 0) parts.push(`${summary.added} added`);
	if (summary.removed > 0) parts.push(`${summary.removed} removed`);
	return parts.length > 0 ? parts.join(", ") : undefined;
}

/**
 * Collapsed diff: a few leading rows plus a `… N more lines` hint. Expanded diffs show all rows.
 */
export function renderDiff(
	rows: readonly DiffRow[],
	options: { width: number; filePath?: string; expanded: boolean; collapsedLines: number; theme: Theme },
): string[] {
	const { rows: visible, hidden } = options.expanded
		? { rows: [...rows], hidden: 0 }
		: limitRows(rows, options.collapsedLines);
	const lines = renderDiffRows(visible, options.width, options.filePath, options.theme);
	if (hidden > 0) {
		lines.push(truncateToWidth(options.theme.fg("dim", `… ${hidden} more line${hidden === 1 ? "" : "s"}`), options.width, "…"));
	}
	return lines;
}
