import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/**
 * Unified rounded-box frame (modeled after MiniMax Code panel-frame / general TUI rounded frames; custom implementation).
 * Discipline: only for popup panels (/context modal, text preview); transcript tool cards keep plain tree guides without boxes.
 * Structural lines truncate with "" (so box geometry is never broken by …); body lines truncate with "…".
 */

/** Minimal theme surface for rounded frames (subset of Pi theme). */
export type FrameTheme = {
	fg(color: string, text: string): string;
	bold?: (text: string) => string;
};

/** Below this width, skip box borders and fall back to plain text (narrow-width fallback inspired by mcode panel-frame). */
export const FRAME_MIN_WIDTH = 12;

export type FrameHeaderOptions = {
	/**
	 * Right-aligned metadata (e.g. `[esc]`): rendered as `… [esc]╮`, 5 cols wide at width-6..width-2 —
	 * aligned exactly with escCloseHitbox (`left+width-5 .. left+width-1`).
	 */
	meta?: string;
	/** Meta text color (can switch to `text` on hover). Defaults to `muted`. */
	metaColor?: string;
	/** Title color; defaults to `accent`. */
	titleColor?: string;
};

/**
 * Rounded-box top border with embedded title: `╭─ Context Usage ───── [esc]╮`.
 * Oversized titles truncate by visible width (""); narrower than FRAME_MIN_WIDTH falls back to bare title.
 */
export function frameHeader(
	theme: FrameTheme,
	width: number,
	title: string,
	options: FrameHeaderOptions = {},
): string {
	const safe = Math.max(0, Math.floor(width));
	const { meta, metaColor = "muted", titleColor = "accent" } = options;
	if (safe < FRAME_MIN_WIDTH) return truncateToWidth(title, safe, "");
	const metaWidth = meta ? visibleWidth(meta) : 0;
	// `╭─ ` (3) + title + ` ` (1) + fill + (before meta: ` ` 1 + meta) + `╮` (1);
	// reserve 1 extra column for minimum fill so the `─` separator never disappears.
	const budget = Math.max(0, meta ? safe - 7 - metaWidth : safe - 6);
	const clipped = truncateToWidth(title, budget, "");
	const styledTitle = theme.fg(
		titleColor,
		typeof theme.bold === "function" ? theme.bold(clipped) : clipped,
	);
	const fillCount = Math.max(1, (meta ? safe - 6 - metaWidth : safe - 5) - visibleWidth(clipped));
	const metaPart = meta ? ` ${theme.fg(metaColor, meta)}` : "";
	return `╭─ ${styledTitle} ${"─".repeat(fillCount)}${metaPart}╮`;
}

/**
 * Content row: `│ content │`, body budget width-4 (1 column padding each side).
 * Oversized content truncates with "…"; narrower than FRAME_MIN_WIDTH falls back to bare content.
 */
export function frameRow(
	theme: FrameTheme,
	width: number,
	content: string,
	color = "border",
): string {
	const safe = Math.max(0, Math.floor(width));
	if (safe < FRAME_MIN_WIDTH) return truncateToWidth(content, safe, "");
	const inner = Math.max(0, safe - 4);
	const body = truncateToWidth(content, inner, "…");
	const pad = " ".repeat(Math.max(0, inner - visibleWidth(body)));
	return `${theme.fg(color, "│")} ${body}${pad} ${theme.fg(color, "│")}`;
}

/** Middle divider `├───┤`; returns empty below FRAME_MIN_WIDTH (borderless fallback draws no rule). */
export function frameDivider(theme: FrameTheme, width: number, color = "border"): string {
	const safe = Math.max(0, Math.floor(width));
	if (safe < FRAME_MIN_WIDTH) return "";
	return theme.fg(color, `├${"─".repeat(Math.max(0, safe - 2))}┤`);
}

/** Bottom border `╰───╯`; returns empty below FRAME_MIN_WIDTH. */
export function frameBottom(theme: FrameTheme, width: number, color = "border"): string {
	const safe = Math.max(0, Math.floor(width));
	if (safe < FRAME_MIN_WIDTH) return "";
	return theme.fg(color, `╰${"─".repeat(Math.max(0, safe - 2))}╯`);
}
