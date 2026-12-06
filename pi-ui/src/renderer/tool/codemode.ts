/**
 * Result rendering for `codemode`: collapsed view formats nested calls as a tree
 * like a tool group, closing the final row with └.
 *
 * Data comes from `result.details.calls` (CodemodeNestedCall[], also present in
 * partial updates), so nested call progress is visible while running. Two caveats:
 *
 * - Nested calls do not get their own rows: Pi skips `tool_execution_start` with
 *   `parentToolCallId`, so progress can only be shown here.
 * - Output begins with "Script completed\nWall time …\nOutput:\n" (which native Pi
 *   also strips); both line counting and expanded body must strip it, otherwise
 *   the collapsed summary counts 3 extra lines.
 */
import { highlightCode } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { config } from "../../config/config.ts";
import { stripAnsi } from "../../utils/ansi-text.ts";
import { oneLine } from "../../utils/format.ts";
import { toolLoadingIcon } from "../../utils/tool-loading-icon.ts";
import { sanitizeToolResultText } from "../../utils/tool-result-sanitize.ts";
import { expandedLineLimit } from "../transcript/scope.ts";
import { mcpToolTitle } from "./mcp-title.ts";
import {
	humanizeToolLabel,
	renderToolSummary,
	showMoreHintText,
	type ToolCallSummary,
	toolCallSummary,
} from "./names.ts";
import { formatToolDuration, headTruncateToWidth, toolViewportWidth } from "./result.ts";

export const CODEMODE_TOOL_NAME = "codemode";

/** Max nested calls shown in collapsed view (matches native Pi; earlier ones fold into one line). */
const COLLAPSED_CALL_LIMIT = 8;
/** Collapsed body indent: 1 space so ├/└ aligns directly beneath the title checkmark (" ✓"). */
const INDENT = " ";

/** Script result header; only treated as header when the whole block matches exactly. */
const SCRIPT_HEADER = /^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;

export type CodemodeNestedCall = {
	name?: unknown;
	/** Compact JSON; Pi truncates overly long strings, causing JSON.parse to fail. */
	args?: unknown;
	status?: unknown;
	durationMs?: unknown;
	error?: unknown;
	cost?: unknown;
};

export function codemodeCalls(result: any): CodemodeNestedCall[] {
	const calls = result?.details?.calls;
	return Array.isArray(calls) ? calls : [];
}

/** Output body with the script header stripped and terminal escapes sanitized. */
export function codemodeOutputText(result: any): string {
	const content = Array.isArray(result?.content) ? result.content : [];
	const blocks = content
		.filter((item: any) => item?.type === "text")
		.map((item: any) => String(item?.text ?? ""));
	if (blocks.length > 0 && SCRIPT_HEADER.test(blocks[0]!)) blocks.shift();
	return sanitizeToolResultText(blocks.join("\n"), 16_384).trim();
}

export function codemodeOutputLineCount(result: any): number {
	const text = codemodeOutputText(result).replace(/\n+$/, "");
	return text ? text.split("\n").length : 0;
}

/** Summary line segments ordered by priority; trimmed from the tail to fit width. */
export function codemodeSummaryParts(
	calls: readonly CodemodeNestedCall[],
	outputLines: number,
	running: boolean,
): string[] {
	const total = calls.length;
	const failed = calls.filter((call) => call?.status === "error").length;
	const runningCount = calls.filter((call) => !call?.status || call?.status === "running").length;
	const parts: string[] = [];
	if (running) {
		if (runningCount)
			parts.push(`${runningCount} ${runningCount === 1 ? "call" : "calls"} running`);
		const done = total - runningCount;
		if (done) parts.push(`${done} done`);
		if (failed) parts.push(`${failed} failed`);
		return parts.length ? parts : ["running…"];
	}
	if (total) parts.push(`${total} ${total === 1 ? "call" : "calls"}`);
	if (failed) parts.push(`${failed} failed`);
	if (outputLines) parts.push(`${outputLines} ${outputLines === 1 ? "line" : "lines"} output`);
	return parts.length ? parts : ["Done"];
}

/** When too wide, drop segments from the tail (output line count first, then call count) without breaking words. */
function fitSummaryParts(parts: readonly string[], width: number): string {
	const kept = [...parts];
	while (kept.length > 1 && visibleWidth(kept.join(" · ")) > width) kept.pop();
	const text = kept.join(" · ");
	return visibleWidth(text) <= width ? text : headTruncateToWidth(text, width);
}

/**
 * Script lines when there are no nested calls: statements listed with │ rails,
 * capped at `expandedInputMaxLines`; overflow folds into `… N more lines`.
 * Comments, blank lines, and `// @options` are omitted.
 */
export function codemodeCodeLines(
	code: unknown,
	fg: (color: string, text: string) => string,
	rowWidth: number,
): string[] {
	if (typeof code !== "string" || !code.trim()) return [];
	const statements: string[] = [];
	let skippingBlock = false;
	for (const raw of code.split("\n")) {
		const line = raw.trim();
		if (skippingBlock) {
			if (line.includes("*/")) skippingBlock = false;
			continue;
		}
		if (line.startsWith("/*")) {
			if (!line.includes("*/")) skippingBlock = true;
			continue;
		}
		if (!line || line.startsWith("//") || line.startsWith("*")) continue;
		const text = oneLine(line);
		if (text) statements.push(text);
	}
	if (statements.length === 0) return [];
	const limit = Math.max(1, expandedLineLimit(config.expandedInputMaxLines));
	const visible = statements.slice(0, limit);
	const rail = `${INDENT}${fg("dim", "│")} `;
	const lines = visible.map((statement) =>
		truncateToWidth(`${rail}${highlightCodeSummary(statement)}`, rowWidth, ""),
	);
	const hidden = statements.length - visible.length;
	if (hidden > 0) {
		lines.push(
			truncateToWidth(
				`${rail}${fg("dim", `… ${hidden} more ${hidden === 1 ? "line" : "lines"}`)}`,
				rowWidth,
				"",
			),
		);
	}
	return lines;
}

/**
 * Wrap in `() => { … }` and extract the middle token so JS statement fragments
 * highlight reliably. Falls back to raw text on failure or unstyled output.
 */
export function highlightCodeSummary(summary: string): string {
	try {
		const lines = highlightCode(`() => { ${summary} }`, "javascript");
		const colored = lines[0]?.replace(/^\(\) => \{ /, "").replace(/ \}$/, "");
		return colored && stripAnsi(colored) === summary ? colored : summary;
	} catch {
		return summary;
	}
}

/** Matches native Pi: show two significant digits below 1 cent. */
function formatCost(cost: number): string {
	return `$${cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`;
}

/** Duration and cost for a single nested call (plain text; caller handles coloring). */
function callMeta(call: CodemodeNestedCall): string[] {
	const out: string[] = [];
	const duration = call?.durationMs;
	if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) {
		out.push(formatToolDuration(duration));
	}
	const cost = call?.cost;
	if (typeof cost === "number" && Number.isFinite(cost) && cost > 0) out.push(formatCost(cost));
	return out;
}

/** Object recovered from truncated compact JSON; `complete` indicates whether it was intact originally. */
type ParsedCallArgs = { args: Record<string, unknown>; complete: boolean };

/** Candidate closing sequences for truncated strings: try closing string first, then arrays and objects. */
const REPAIR_CLOSERS = ['"}', '"}]}', '"}}', "}", "]}"];

/**
 * Nested call args: parse directly first; if Pi truncated from the tail (>200 chars),
 * back off character-by-character and append closing delimiters to recover the longest
 * parseable object. Leading fields (path/command/pattern) survive truncation;
 * clipped trailing values cannot be recovered.
 */
function parseCallArgs(raw: string): ParsedCallArgs | undefined {
	try {
		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return { args: parsed, complete: true };
		}
		return undefined;
	} catch {
		// Truncated string: attempt repair
	}
	const body = raw.endsWith("...") ? raw.slice(0, -3) : raw;
	if (!body.startsWith("{")) return undefined;
	for (let end = body.length; end > 0; end--) {
		for (const closer of REPAIR_CLOSERS) {
			try {
				const parsed = JSON.parse(body.slice(0, end) + closer);
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
				// An empty object recovered no fields; shorter prefixes will also be empty
				if (Object.keys(parsed).length === 0) return undefined;
				return { args: parsed, complete: false };
			} catch {
				// Try next closer / next length
			}
		}
	}
	return undefined;
}

/** Nested call args: reuse field-chain summary when parseable, or raw text when unrecognizable (even after repair). */
function callSummary(call: CodemodeNestedCall): ToolCallSummary {
	const name = String(call?.name ?? "tool");
	const title = mcpToolTitle({ toolName: name }) ?? humanizeToolLabel(name);
	const raw = typeof call?.args === "string" ? call.args : "";
	if (!raw) return { main: title, detail: "" };
	const parsed = parseCallArgs(raw);
	if (parsed) {
		const summary = toolCallSummary(name, parsed.args, { title, variant: "default" });
		// Truncated string with partial fields recovered: only use structured summary when the
		// field chain matched (payload picked by field chain, not fallback path/main title);
		// otherwise fall back to raw text rather than expanding incomplete JSON.
		const recognized = summary.payload !== undefined || summary.path !== undefined;
		// Fully parsed args: use colored title + payload summary; partially recovered args with
		// recognized fields also read better than truncated raw text. Fall back to raw otherwise.
		if (parsed.complete || recognized) return summary;
	}
	return { main: title, detail: "", payload: raw };
}

function statusIcon(status: unknown, theme: any): string {
	switch (status) {
		case "ok":
			return theme.fg("success", "✓");
		case "error":
			return theme.fg("error", "✗");
		case "cancelled":
			return theme.fg("muted", "⊘");
		default:
			// Running: frame is read inside render(); animation timer only calls requestRender
			return theme.fg("dim", toolLoadingIcon());
	}
}

function callRow(call: CodemodeNestedCall, theme: any, rowWidth: number): string {
	const fg = theme.fg.bind(theme);
	const prefix = `${INDENT}${fg("dim", "├")} ${statusIcon(call?.status, theme)} `;
	// Append detail (read's offset/limit, etc.) after the title just like group rows
	const summary = callSummary(call);
	const detail = fg("dim", summary.detail);
	const suffix = callMeta(call)
		.map((text) => ` ${fg("dim", text)}`)
		.join("");
	const mainWidth = Math.max(
		0,
		rowWidth - visibleWidth(prefix) - visibleWidth(detail) - visibleWidth(suffix),
	);
	const row = `${prefix}${renderToolSummary(summary, mainWidth, fg)}${detail}${suffix}`;
	return truncateToWidth(row, rowWidth, "");
}

/**
 * Collapsed lines (including live partial updates): nested calls all use ├ and
 * the final summary row closes with └, matching the tool group tree.
 */
export function codemodeCollapsedLines(options: {
	result: any;
	theme: any;
	running: boolean;
	isError: boolean;
	width: number;
	/** Use `text` color for the expand hint when hovering the card, matching other collapsed cards. */
	hovered?: boolean;
	/** Script source; used to render code lines when there are no nested calls. */
	code?: unknown;
}): string[] {
	const { result, theme, running, isError } = options;
	const fg = theme.fg.bind(theme);
	const calls = codemodeCalls(result);
	const rowWidth = toolViewportWidth(options.width);
	const shown = calls.slice(-COLLAPSED_CALL_LIMIT);
	const lines: string[] = [];
	// When there are no nested calls, the script itself is the only clue: list statements
	// with │ rails up to expandedInputMaxLines, and still close the summary with └.
	if (shown.length === 0) {
		lines.push(...codemodeCodeLines(options.code, fg, rowWidth));
	}
	if (shown.length < calls.length) {
		const hidden = calls.length - shown.length;
		lines.push(
			truncateToWidth(
				`${INDENT}${fg("dim", "├")} ${fg("dim", `… ${hidden} earlier ${hidden === 1 ? "call" : "calls"}`)}`,
				rowWidth,
				"",
			),
		);
	}
	for (const call of shown) lines.push(callRow(call, theme, rowWidth));

	const summary = codemodeSummaryParts(calls, codemodeOutputLineCount(result), running);
	// Close with └ when lines exist above (nested calls or code summary); otherwise omit connector
	const prefix = lines.length > 0 ? `${INDENT}${fg("dim", "└")} ` : INDENT;
	// Keep the dot dim; hover only highlights the clickable text.
	const hint = running
		? ""
		: ` ${fg("dim", "·")} ${fg(options.hovered ? "text" : "dim", showMoreHintText())}`;
	const bodyWidth = Math.max(1, rowWidth - visibleWidth(prefix) - visibleWidth(hint));
	const body = fg(isError ? "error" : "muted", fitSummaryParts(summary, bodyWidth));
	lines.push(truncateToWidth(`${prefix}${body}${hint}`, rowWidth, ""));
	return lines;
}

/** Expanded body: all nested calls (with error text) + output without script header + full output path. */
export function codemodeExpandedBody(result: any): string {
	const parts: string[] = [];
	const calls = codemodeCalls(result);
	if (calls.length > 0) {
		parts.push(
			calls
				.map((call) => {
					const name = String(call?.name ?? "tool");
					const raw = typeof call?.args === "string" ? call.args : "";
					const meta = callMeta(call);
					const head = [name, raw, ...meta].filter(Boolean).join(" ");
					const error =
						typeof call?.error === "string" && call.error
							? `\n    ${call.error.split("\n").join("\n    ")}`
							: "";
					return `${head}${error}`;
				})
				.join("\n"),
		);
	}
	const output = codemodeOutputText(result);
	if (output) parts.push(output);
	const full = result?.details?.fullOutputPath;
	if (typeof full === "string" && full.trim()) parts.push(`Full output: ${full.trim()}`);
	return parts.join("\n\n");
}

/**
 * Collapsed result component. Only the summary row triggers expand, matching diff cards;
 * rows are cheap so it does not cache locally (settled cards have full-row paint caching,
 * and running cards recompute per frame anyway). Hover state is read in render() to stay
 * in sync with mouse motion requestRender calls.
 */
export function createCodemodeResultComponent(options: {
	result: any;
	theme: any;
	running: boolean;
	isError: boolean;
	/** Collapsed hover lookup, shared with diff cards (mouse/hover). */
	isHovered?: () => boolean;
	/** Script source; used to render code lines when there are no nested calls. */
	code?: unknown;
}): any {
	const { result, theme, running, isError } = options;
	return {
		render(width: number): string[] {
			return codemodeCollapsedLines({
				result,
				theme,
				running,
				isError,
				width,
				hovered: options.isHovered?.() ?? false,
				code: options.code,
			});
		},
		invalidate(): void {},
		isCollapsedHintLine(plainLine: string): boolean {
			return !running && /(click to show more|to show more)\s*$/.test(stripAnsi(plainLine));
		},
	};
}
