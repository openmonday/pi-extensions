/**
 * Shared top-level ANSI/terminal control sequence utilities.
 *
 * Consolidates duplicated stripping logic previously scattered across
 * renderer/grouping.ts, renderer/mouse/packets.ts, and renderer/compact/mode.ts
 * for shared use by renderer and feature modules.
 */

/** Single CSI sequence (colors, cursor, etc.: SGR/CUP/ED/...). */
const CSI_SEQUENCE_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
/** OSC sequence (e.g. \x1b]8;;url\x07 or ST terminated; embedded ESC is disallowed in payload, see below). */
const OSC_SEQUENCE_STRICT_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
/** APC sequence: zero-width row markers for mouse hit-testing (\x1b_cc:…\x07), kitty images (\x1b_G…\x1b\\). */
const APC_SEQUENCE_RE = /\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/g;

/** Strip all CSI sequences from a line. */
export function stripAnsi(line: string): string {
	return line.replace(CSI_SEQUENCE_RE, "");
}

/** Strip terminal sequences only while preserving layout (newlines/whitespace intact), for hit-range calculation. */
export function stripTerminalSequencesPreservingLayout(value: string): string {
	// Use strict OSC variant: visible text wrapped by OSC8 hyperlinks (`\x1b]8;;URI ST text \x1b]8;;ST`)
	// must be preserved while stripping only the sequences; a permissive regex would greedily eat link text
	// and skew hit-testing columns.
	return value
		.replace(OSC_SEQUENCE_STRICT_RE, "")
		.replace(APC_SEQUENCE_RE, "")
		.replace(CSI_SEQUENCE_RE, "");
}

/** Strip terminal sequences and collapse whitespace (for plain-text comparison). */
export function stripTerminalSequences(value: string): string {
	return stripTerminalSequencesPreservingLayout(value).replace(/\s+/g, " ").trim();
}

/** Whether a line still has visible text after stripping CSI/OSC/APC sequences (used to detect tool card content bounds). */
export function hasVisibleText(line: string): boolean {
	// Use stricter OSC variant: avoid swallowing trailing text when payload contains embedded ESC, preserving compact-mode semantics.
	return (
		line
			.replace(CSI_SEQUENCE_RE, "")
			.replace(OSC_SEQUENCE_STRICT_RE, "")
			.replace(APC_SEQUENCE_RE, "")
			.trim().length > 0
	);
}

const KITTY_IMAGE_PREFIX = "\x1b_G";
const ITERM2_IMAGE_PREFIX = "\x1b]1337;File=";

/** Whether the line contains an inline image sequence (kitty APC or iTerm2 OSC 1337). */
export function isImageLine(line: string): boolean {
	return line.includes(KITTY_IMAGE_PREFIX) || line.includes(ITERM2_IMAGE_PREFIX);
}

/**
 * Row count occupied by an inline image in the terminal and its growth direction
 * relative to the anchor row. Kitty anchors on the first row and grows downward (`r=N`);
 * iTerm2 anchors on the last row and moves up before drawing (`\x1b[NA`).
 */
export function imagePlacement(line: string): { rows: number; grows: "down" | "up" } | undefined {
	const kittyControls = /\x1b_G([^;]*);/.exec(line)?.[1];
	if (kittyControls !== undefined) {
		const rows = Number(/(?:^|,)r=(\d+)/.exec(kittyControls)?.[1]);
		return { rows: rows >= 1 ? rows : 1, grows: "down" };
	}
	if (line.includes(ITERM2_IMAGE_PREFIX)) {
		const up = Number(/\x1b\[(\d+)A/.exec(line)?.[1]);
		return { rows: up >= 1 ? up + 1 : 1, grows: "up" };
	}
	return undefined;
}

/** Two row roles in an inline image block: anchor carries the image sequence; filler is the blank rows it spans. */
export type ImageRowKind = "anchor" | "filler";

/**
 * Identify rows belonging to inline image blocks and their roles.
 *
 * In final output both row types must remain zero-width (or only carry a small
 * prefix before the anchor): pi-tui recognizes an image block by an anchor row
 * containing the image sequence followed by consecutive zero-width rows. Painting
 * background/spaces onto the anchor draws over the top row of the image, and any
 * non-zero width on a filler row breaks image detection and paints a blank block.
 */
export function imageBlockRows(rows: string[]): Map<number, ImageRowKind> {
	const kinds = new Map<number, ImageRowKind>();
	for (let index = 0; index < rows.length; index++) {
		const placement = imagePlacement(rows[index]);
		if (!placement) continue;
		kinds.set(index, "anchor");
		const start = placement.grows === "up" ? index - placement.rows + 1 : index + 1;
		const end = placement.grows === "down" ? index + placement.rows - 1 : index - 1;
		for (let row = Math.max(0, start); row <= Math.min(rows.length - 1, end); row++) {
			if (!kinds.has(row)) kinds.set(row, "filler");
		}
	}
	return kinds;
}

/**
 * Range of rows that must be preserved (first/last row indices; first is -1 when empty).
 * Inline image rows must be included in full per placement: the blank rows before/after
 * the anchor are space claimed by the image itself, so trimming them would cause the image
 * to overwrite subsequent rendered content.
 */
export function contentRowRange(rows: string[]): { first: number; last: number } {
	let first = -1;
	let last = -1;
	const keep = (start: number, end: number) => {
		const boundedStart = Math.max(0, start);
		first = first < 0 ? boundedStart : Math.min(first, boundedStart);
		last = Math.max(last, Math.min(rows.length - 1, end));
	};
	for (let index = 0; index < rows.length; index++) {
		const placement = imagePlacement(rows[index]);
		if (placement) {
			if (placement.grows === "down") keep(index, index + placement.rows - 1);
			else keep(index - placement.rows + 1, index);
			continue;
		}
		if (hasVisibleText(rows[index])) keep(index, index);
	}
	return { first, last };
}

/** Strip background-color ANSI sequences (for re-painting background rows). */
export function stripBackgroundAnsi(line: string): string {
	return line.replace(/\x1b\[(?:4[0-9]|10[0-7]|48(?:(?:;|:)[0-9]+)+|49)m/g, "");
}

/** Strip leading status icon (reused on the first line of tools in expanded groups). */
export function stripLeadingStatusIcon(line: string): string {
	return line.replace(
		// Leading icons: ccstyle uses `·` and native pi output also uses `•`; strip both
		/^((?:\x1b\[[0-9;]*m|[ \t]|[├└│─])*)(?:\x1b\[[0-9;]*m)*(?:[✓✗●○■⬤•·])(?:\x1b\[[0-9;]*m)*\s+/,
		"$1",
	);
}

/** Terminal sequences have zero display width (excluded from plain indices), matching stripAnsi/stripTerminalSequencesPreservingLayout. */
const ANY_SEQUENCE_RE = new RegExp(
	`${CSI_SEQUENCE_RE.source}|${OSC_SEQUENCE_STRICT_RE.source}|${APC_SEQUENCE_RE.source}`,
	"g",
);

/** Keep characters outside [start, end), where base is the plain-string index of text[0]. */
function keepOutsideRange(text: string, base: number, start: number, end: number): string {
	if (base + text.length <= start || base >= end) return text;
	return text.slice(0, Math.max(0, start - base)) + text.slice(Math.max(0, end - base));
}

/**
 * Delete plain-text characters in [start, end) while preserving ANSI styling elsewhere.
 * Sequences inside the range are kept intact so trailing characters (such as closing
 * brackets) inherit prior colors instead of resetting to the terminal default foreground.
 */
export function removeStyledRange(styled: string, start: number, end: number): string {
	if (end <= start) return styled;
	let plain = 0;
	let cursor = 0;
	let out = "";
	for (const match of styled.matchAll(ANY_SEQUENCE_RE)) {
		const text = styled.slice(cursor, match.index);
		out += keepOutsideRange(text, plain, start, end);
		plain += text.length;
		out += match[0];
		cursor = match.index + match[0].length;
	}
	return out + keepOutsideRange(styled.slice(cursor), plain, start, end);
}
