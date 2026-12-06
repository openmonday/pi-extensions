import { homedir } from "node:os";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { sanitizeToolResultText } from "./tool-result-sanitize.ts";
import { measureWidth } from "./width.ts";

/** Execution elapsed/output-size keys and short formatter (source of truth in tool-metrics.ts; re-exported to prevent drift). */
export {
	attachExecuteMetrics,
	ELAPSED_MS_KEY,
	formatElapsedShort,
	OUTPUT_CHARS_KEY,
} from "./tool-metrics.ts";
/** Token/count abbreviation: exact below 1k, k below 1M, M at >=1M. Shared by footer and working message. */
export function formatTokenCount(value: number): string {
	if (value < 1000) return `${value}`;
	if (value < 10_000) return `${(value / 1000).toFixed(1)}k`;
	if (value < 1_000_000) return `${Math.round(value / 1000)}k`;
	if (value < 10_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
	return `${Math.round(value / 1_000_000)}M`;
}

/** Milliseconds -> "1h 2m 3s"/"2m 3s"/"3s"; returns "" (omitted) below 1 second. */
export function formatDuration(ms: number): string {
	const totalSec = Math.floor(ms / 1000);
	if (totalSec < 1) return "";
	const hours = Math.floor(totalSec / 3600);
	const minutes = Math.floor((totalSec % 3600) / 60);
	const seconds = totalSec % 60;
	if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
	if (minutes > 0) return `${minutes}m ${seconds}s`;
	return `${seconds}s`;
}

/** Claude-style compact token count: 18 / 1.4k / 12k (same convention for working-message and statusline). */
export function formatTokens(value: number): string {
	// Upstream occasionally passes NaN / Infinity (missing fields, div-by-zero); avoid leaking "NaNk" into statusline.
	if (!Number.isFinite(value)) return "?";
	const n = Math.max(0, Math.round(value));
	if (n < 1000) return String(n);
	const k = n / 1000;
	if (k < 10) {
		const oneDecimal = Math.round(k * 10) / 10;
		return `${oneDecimal % 1 === 0 ? oneDecimal.toFixed(0) : oneDecimal.toFixed(1)}k`;
	}
	return `${Math.round(k)}k`;
}

/**
 * Abbreviate cwd: HOME -> `~` (preserving separator after `~`).
 * Unlike naive `startsWith(home)`, `/home/user2` will not match `/home/user`;
 * recognizes both `/` and `\` separators on Windows.
 */
export function shortenCwd(cwd: string, home: string = homedir()): string {
	if (!cwd) return cwd;
	if (!home) return cwd;
	if (cwd === home) return "~";
	if (cwd.startsWith(`${home}/`) || cwd.startsWith(`${home}\\`)) {
		return `~${cwd.slice(home.length)}`;
	}
	return cwd;
}

/**
 * Timestamp -> "11/15 6:51 PM" (M/D + 12-hour clock, English AM/PM).
 * Includes the date because time-of-day alone is ambiguous across multi-day sessions.
 * Formatted manually instead of toLocaleTimeString/toLocaleDateString: newer ICU emits
 * U+202F narrow no-break space before AM/PM and varies date separators across locales/versions.
 * Invalid values return "" so callers omit this segment.
 */
export function formatTimestamp(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "";
	const date = new Date(ms);
	const hour = date.getHours() % 12 || 12;
	const minute = String(date.getMinutes()).padStart(2, "0");
	return `${date.getMonth() + 1}/${date.getDate()} ${hour}:${minute} ${date.getHours() < 12 ? "AM" : "PM"}`;
}

/** Collapse text to a single line: flatten whitespace/newlines and truncate by column width with ellipsis. */
export function oneLine(value: unknown, max = 96): string {
	const text = sanitizeToolResultText(String(value ?? ""), 4096)
		.replace(/\s+/g, " ")
		.trim();
	return truncateByWidth(text, max);
}

/** Token count with unit: one decimal place, matching notification fixtures. */
export function formatTokenCountWithUnit(value: number): string {
	const count =
		value < 1000
			? `${value}`
			: value < 1_000_000
				? `${(value / 1000).toFixed(1)}k`
				: `${(value / 1_000_000).toFixed(1)}M`;
	return `${count} token`;
}

/** Pad a line to an exact visible width, truncating with ellipsis when wider. */
export function padLine(text: string, width: number): string {
	const truncated = truncateToWidth(text, width, "…");
	return truncated + " ".repeat(Math.max(0, width - visibleWidth(truncated)));
}

/**
 * Truncate plain text by visible column width (CJK counts as 2 columns; never splits a wide char
 * or emoji grapheme cluster), appending ellipsis if wider. Matches `slice(0, max-1) + "…"`
 * verbatim for ASCII; injects no ANSI.
 *
 * Must iterate by **grapheme cluster** rather than code point: `👨‍👩‍👧‍👦`, `🇨🇳`, `👍🏽` are
 * multi-code-point single clusters; splitting by code point leaves broken clusters or misaligned output.
 */
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function truncateByWidth(text: string, max: number, ellipsis = "…"): string {
	if (max <= 0) return "";
	if (measureWidth(text) <= max) return text;
	const budget = Math.max(0, max - measureWidth(ellipsis));
	let width = 0;
	let end = 0;
	for (const { segment } of GRAPHEME_SEGMENTER.segment(text)) {
		const w = measureWidth(segment);
		if (width + w > budget) break;
		width += w;
		end += segment.length;
	}
	return text.slice(0, end) + ellipsis;
}
