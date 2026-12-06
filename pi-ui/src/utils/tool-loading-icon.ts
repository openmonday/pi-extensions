export const TOOL_LOADING_INTERVAL_MS = 80;

/** Pending dot breathing period: bright (`accent`) for 800ms, dim for 800ms (1.6s full cycle). */
export const PENDING_DOT_INTERVAL_MS = 800;

const BRAILLE_LOADING_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/**
 * Title-row status gutter: 1-col glyph + 1-col trailing space = fixed 2 columns.
 * All status glyphs must share the same width so the title does not shift when pending settles.
 */
export const TOOL_STATUS_GLYPH_WIDTH = 1;
export const TOOL_GUTTER_WIDTH = TOOL_STATUS_GLYPH_WIDTH + 1;

/** Static dot for queued state: `⏺` on darwin, `●` on other platforms (fixed-width fallback for alignment). */
export function queuedToolGlyph(): string {
	return process.platform === "darwin" ? "⏺" : "●";
}

export type ToolStatusGlyphKind = "running" | "queued" | "success" | "error" | "halted";

/** Five-state glyphs (reimplemented from Claude Code ToolUseLoader: in-place reuse, fixed column width). */
export function toolStatusGlyph(kind: ToolStatusGlyphKind, now = Date.now()): string {
	switch (kind) {
		case "running":
			return toolLoadingIcon(now);
		case "queued":
			return queuedToolGlyph();
		case "success":
			return "✓";
		case "error":
			return "✗";
		// Interrupted by user action (not a real failure): hollow dim circle, matching mcode cancelled vocabulary.
		case "halted":
			return "○";
	}
}

export function toolLoadingIcon(now = Date.now()): string {
	return BRAILLE_LOADING_FRAMES[
		Math.floor(now / TOOL_LOADING_INTERVAL_MS) % BRAILLE_LOADING_FRAMES.length
	]!;
}

/**
 * Breathing color for running dots: `accent` on even phase, `dim` on odd phase.
 * Pure function (injectable time), shared by group headers and single pending tools;
 * changes color only, never glyph, keeping width stable without jitter.
 */
export function pendingDotColor(now = Date.now()): "accent" | "dim" {
	return Math.floor(now / PENDING_DOT_INTERVAL_MS) % 2 === 0 ? "accent" : "dim";
}
