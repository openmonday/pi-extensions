import { inspect } from "node:util";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { oneLine } from "../../utils/format.ts";
import { sanitizeToolResultText } from "../../utils/tool-result-sanitize.ts";

const TOOL_VIEWPORT_WIDTH_RATIO = 0.8;
/** Max right gutter on wide screens: switch to fixed gutter when proportional gutter exceeds this. */
const TOOL_VIEWPORT_MAX_GUTTER = 24;

export function toolViewportWidth(width: number): number {
	return Math.max(
		1,
		Math.floor(width * TOOL_VIEWPORT_WIDTH_RATIO),
		Math.floor(width) - TOOL_VIEWPORT_MAX_GUTTER,
	);
}

/** Single-level indent wrapper matching default tool results. Child deducts the 1 leading space; the extra 2 cols on ⎿ lines are absorbed by truncateToWidth. */
export function insetComponent(component: any): any {
	const wrapped: Record<string, unknown> = {
		render: (width: number) =>
			component.render(Math.max(1, width - 1)).map((line: string) => {
				const nestedMarker = line.replace(/^((?:\x1b\[[0-?]*[ -/]*[@-~])*)⎿/, "$1  ⎿");
				return truncateToWidth(` ${nestedMarker}`, Math.max(0, width), "");
			}),
		invalidate: () => component.invalidate?.(),
	};
	// Forward remainder-line predicate from inner diff: mouse layer only sees this wrapper.
	if (typeof component.isCollapsedHintLine === "function") {
		wrapped.isCollapsedHintLine = (line: string) => component.isCollapsedHintLine(line);
	}
	return wrapped;
}

/**
 * Expanded-card inner wrapper: shift `⎿` lines right by 2 cols (Box pad 1 + 2 = title text col),
 * keeping remaining lines flush left. Matches `   ⎿` visual column in collapsed `insetComponent`.
 */
export function expandedBodyComponent(component: any): any {
	const wrapped: Record<string, unknown> = {
		render: (width: number) =>
			component
				.render(width)
				.map((line: string) =>
					truncateToWidth(
						line.replace(/^((?:\x1b\[[0-?]*[ -/]*[@-~])*)⎿/, "$1  ⎿"),
						Math.max(0, width),
						"",
					),
				),
		invalidate: () => component.invalidate?.(),
	};
	if (typeof component.isCollapsedHintLine === "function") {
		wrapped.isCollapsedHintLine = (line: string) => component.isCollapsedHintLine(line);
	}
	return wrapped;
}

function rawTextFromResult(result: any): string {
	return Array.isArray(result?.content)
		? result.content
				.filter((item: any) => item?.type === "text")
				.map((item: any) => String(item.text ?? ""))
				.join("\n")
		: "";
}

function detailsFromResult(result: any): string {
	if (result?.details === undefined) return "";
	const details =
		typeof result.details === "string"
			? result.details
			: inspect(result.details, { depth: 8, breakLength: 100, compact: false });
	return sanitizeToolResultText(details, 16_384);
}

export function textFromResult(result: any, expanded = false): string {
	// Compact previews only need short text; bound sanitize work.
	const content = sanitizeToolResultText(rawTextFromResult(result), 16_384);
	const details = detailsFromResult(result);
	if (!content) return details;
	if (!expanded || !details || details === content) return content;
	return `${content}\nDetails:\n${details}`;
}

/**
 * For live running shell tail previews: slice the tail window before stripping terminal escapes.
 *
 * `textFromResult`'s 16KB cap takes the head, whereas Pi's bash result is already the
 * "last 2000 lines / 50KB"; taking the head would freeze live tail previews of long
 * commands at <=34KB before the end, hiding new output. Slice from the tail and drop
 * the potentially split leading partial line.
 */
export function tailTextFromResult(result: any, maxChars = 16_384): string {
	const text = rawTextFromResult(result);
	if (text.length <= maxChars) return sanitizeToolResultText(text);
	const window = text.slice(-maxChars);
	const newline = window.indexOf("\n");
	return sanitizeToolResultText(newline === -1 ? window : window.slice(newline + 1));
}

/**
 * Pi's bash output accumulator reports true total lines (including tail-truncated lines)
 * in `details.truncation.totalLines`. Returns undefined when unavailable.
 */
export function outputTotalLines(result: any): number | undefined {
	const total = result?.details?.truncation?.totalLines;
	return typeof total === "number" && Number.isFinite(total) && total >= 0 ? total : undefined;
}

/** Raw abort messages (`This operation was aborted`, etc.) -> collapsed row normalizes to `Operation aborted` (matching compact-mode). */
export function isAbortedResultText(text: string): boolean {
	return /operation was aborted|request was aborted|aborted by user/i.test(text.trim());
}

export function outputLineCount(result: any): number {
	const text = rawTextFromResult(result).replace(/\r\n?/g, "\n").replace(/\n+$/, "");
	if (!text) return 0;
	// Count newlines without splitting: collapsed summary runs on every redraw.
	let lines = 1;
	let index = text.indexOf("\n");
	while (index !== -1) {
		lines++;
		index = text.indexOf("\n", index + 1);
	}
	return lines;
}

/**
 * Trailing SDK notice blocks: `[500 entries limit reached. Use limit=1000 for more]`,
 * `[50.0KB limit reached]`, `[Some lines truncated to 500 chars...]`. Multi-line bracketed blocks.
 */
const RESULT_NOTICE_BLOCK_RE =
	/\n+\[(?:\d+ (?:entries|matches|results) limit reached[^\]]*|\d+(?:\.\d+)?(?:B|KB|MB|GB) limit reached|Some lines truncated to \d+ chars[^\]]*)\]\s*$/;

/**
 * Result body lines: strip trailing notice blocks and blank lines. Collapsed `N lines` /
 * `N matches` count from this so truncated outputs do not count `[500 entries limit reached...]` as a result.
 *
 * WeakMap-cached per result object: avoids re-splitting full text on repeated redraws;
 * re-parses when source text changes (streaming updates).
 */
const resultBodyLinesCache = new WeakMap<object, { source: string; lines: string[] }>();

export function resultBodyLines(result: any): string[] {
	const source = rawTextFromResult(result);
	const cached =
		result && typeof result === "object" ? resultBodyLinesCache.get(result) : undefined;
	if (cached && cached.source === source) return cached.lines;
	const body = source
		.replace(/\r\n?/g, "\n")
		.replace(RESULT_NOTICE_BLOCK_RE, "")
		.replace(/\n+$/, "");
	const lines = body ? body.split("\n") : [];
	if (result && typeof result === "object") {
		resultBodyLinesCache.set(result, { source, lines });
	}
	return lines;
}

export function countLines(text: string): number {
	return text
		.trim()
		.split("\n")
		.filter((line) => line.trim().length > 0).length;
}

/**
 * Collapsed result summary text: `N lines returned` (`Read N lines` for read), `Done`,
 * or first error line on failure. Shared by single-card collapsed rows and group child rows;
 * TaskList's tree summary is handled separately by the caller first.
 */
export function collapsedResultSummary(options: {
	result: any;
	toolName: string;
	text: string;
	isError: boolean;
	/** Write result suffix (`Wrote N lines to <path>`); count only when omitted. */
	path?: string;
}): string {
	const { result, toolName, text, isError, path } = options;
	if (isError) {
		// 72 matches original result.ts default error summary truncation width.
		return text ? oneLine(text, 72) : "Failed";
	}
	const outputLines = outputLineCount(result) || countLines(text);
	if (!outputLines) return "Done";
	const lines = `${outputLines} ${outputLines === 1 ? "line" : "lines"}`;
	// CC sentence-style results: verb phrases for read/write, keep others (row remains muted).
	if (toolName === "read") return `Read ${lines}`;
	if (toolName === "write") return path ? `Wrote ${lines} to ${path}` : `Wrote ${lines}`;
	return `${lines} returned`;
}

/** Failure category: user actions (cancelled/rejected/interrupted, dim) vs real errors (red). */
export type ToolFailureKind = "cancelled" | "rejected" | "interrupted" | "error";

const FAILURE_CANCELLED_RE =
	/operation was aborted|request was aborted|aborted by user|cancelled by user|user cancelled|\bcancelled\b|\bcanceled\b/i;
const FAILURE_REJECTED_RE =
	/permission (denied|rejected)|rejected by user|did not approve|approval (was )?(denied|rejected)|not approved/i;
const FAILURE_INTERRUPTED_RE =
	/interrupt requested|execution interrupted|interrupted by user|\binterrupted\b/i;
const FAILURE_PREFIX_RE = /^(error|failed|failure|cancelled|canceled|rejected|interrupted)\s*:/i;

/** Classify failure text (only called when `isError` is true). */
export function classifyToolFailure(text: unknown): ToolFailureKind {
	const value = String(text ?? "");
	if (FAILURE_CANCELLED_RE.test(value)) return "cancelled";
	if (FAILURE_REJECTED_RE.test(value)) return "rejected";
	if (FAILURE_INTERRUPTED_RE.test(value)) return "interrupted";
	return "error";
}

/** Strip `<error>` tags and leading/trailing spaces (adapted from Claude Code FallbackToolUseErrorMessage). */
export function stripFailureTags(text: unknown): string {
	return String(text ?? "")
		.replace(/<\/?error[^>]*>/gi, "")
		.replace(/^[ \t]+|[ \t]+$/g, "");
}

/** Normalize error text: strip tags and prepend `Error:` if unprefixed (cancelled/rejected/interrupted bypass this). */
export function normalizeFailureText(text: unknown): string {
	const clean = stripFailureTags(text).trim();
	if (!clean) return "";
	return FAILURE_PREFIX_RE.test(clean) ? clean : `Error: ${clean}`;
}

/** Single-line collapsed failure text: dim short phrase for user actions, normalized 72-col one-liner for real errors. */
export function failureSummaryText(text: unknown): string {
	const kind = classifyToolFailure(text);
	if (kind === "cancelled" || kind === "interrupted") return "Operation aborted";
	if (kind === "rejected") return "Permission rejected";
	const normalized = normalizeFailureText(text);
	if (!normalized) return "Failed";
	return oneLine(normalized, 72);
}
/**
 * Tool duration: milliseconds under 1s, minutes/hours above 60s
 * so multi-minute commands do not display as `300.0s`.
 */
export function formatToolDuration(ms: number): string {
	const seconds = ms / 1000;
	if (seconds < 1) return `${Math.round(ms)}ms`;
	if (seconds < 60) return `${seconds.toFixed(1)}s`;
	const totalSeconds = Math.floor(seconds);
	const minutes = Math.floor(totalSeconds / 60);
	const remainder = totalSeconds % 60;
	if (minutes < 60) return `${minutes}m ${remainder}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${remainder}s`;
}
/** Expand hint next to trailing `… N more lines`, clicked to open full preview. */
export const SHOW_MORE_LABEL = "· click to show more";

/** Collapsed result line: `   ⎿ <body>`. */
export function renderCollapsedToolResult(body: string, collapsedHint = ""): string {
	return `   ⎿ ${body}${collapsedHint}`;
}

export function renderCollapsedToolResultToWidth(
	body: string,
	collapsedHint: string,
	width: number,
	prefix = "   ⎿ ",
): string {
	const previewWidth = toolViewportWidth(width);
	const bodyWidth = Math.max(1, previewWidth - visibleWidth(prefix) - visibleWidth(collapsedHint));
	return truncateToWidth(
		prefix + middleTruncateToWidth(body, bodyWidth) + collapsedHint,
		previewWidth,
		"",
	);
}

/** Head-truncate to width (keep start, ellipsize end) without emitting ANSI reset (safe inside background cards). */
export function headTruncateToWidth(text: string, width: number): string {
	if (visibleWidth(text) <= width) return text;
	if (width <= 1) return "…";
	let left = "";
	for (const char of Array.from(text)) {
		if (visibleWidth(`${left}…${char}`) > width) break;
		left += char;
	}
	return `${left}…`;
}

/** Middle-truncate to width keeping both ends (used for collapsed rows and tool titles). */
export function middleTruncateToWidth(text: string, width: number): string {
	if (visibleWidth(text) <= width) return text;
	if (width <= 1) return "…";
	const chars = Array.from(text);
	const leftWidth = Math.ceil((width - 1) / 2);
	let left = "";
	let right = "";
	for (const char of chars) {
		if (visibleWidth(left + char) > leftWidth) break;
		left += char;
	}
	for (const char of chars.reverse()) {
		if (visibleWidth(`${left}…${char}${right}`) > width) break;
		right = char + right;
	}
	return `${left}…${right}`;
}
