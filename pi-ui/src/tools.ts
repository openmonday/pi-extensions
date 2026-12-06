/**
 * Claude Code style tool cards, registered through `pi.registerToolRenderer()`.
 *
 * Only the four built-in file/command tools get a custom card; everything else (MCP tools,
 * subagents, codemode, custom tools) keeps Pi's native rendering. `renderShell: "self"` is not
 * used, so the tool name row and expand/collapse behaviour stay exactly as Pi draws them.
 *
 * Call row:    `⏺ Update(src/app.ts)`
 * Result row:  `  ⎿ Updated src/app.ts with 2 additions and 1 removal`, then the unified diff.
 */

import type {
	BashToolDetails,
	EditToolDetails,
	ReadToolDetails,
	Theme,
	ToolRendererResolver,
	ToolRenderers,
	ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Text } from "@earendil-works/pi-tui";
import { type DiffRow, formatSummary, parseDiff, renderDiff, rowsForContent, summarizeDiff } from "./diff.ts";

/** Collapsed diff rows before the `… N more lines` hint. */
const COLLAPSED_DIFF_LINES = 12;
/** Collapsed bash output tail. */
const COLLAPSED_OUTPUT_LINES = 6;
/** Indent for result rows under the call row. */
const RESULT_INDENT = "  ⎿ ";
/** Follow-up rows line up under the result text. */
const RESULT_CONTINUATION = "    ";
/** Left padding Pi applies to tool output rows. */
const OUTPUT_PAD = 2;

const BULLET = "⏺";

/** Minimal shape of an edit call, without importing the tool definition. */
type EditArgs = { path?: string; edits?: Array<{ oldText?: string; newText?: string }> };
type WriteArgs = { path?: string; content?: string };
type BashArgs = { command?: string; timeout?: number };
type ReadArgs = { path?: string; offset?: number; limit?: number };

function oneLine(value: unknown, max = 80): string {
	const text = String(value ?? "")
		.replace(/\s+/g, " ")
		.trim();
	if (visibleWidth(text) <= max) return text;
	return truncateToWidth(text, max - 1, "…");
}

function fileLabel(path: string | undefined): string {
	if (!path) return "(unknown file)";
	const parts = path.split("/");
	const name = parts[parts.length - 1] || path;
	const parent = parts.slice(-2, -1)[0];
	return parent ? `${parent}/${name}` : name;
}

function countLabel(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/**
 * A result card that lays itself out at the width Pi passes to `render()`. Rows are clipped to
 * that width, so no terminal ever sees an overflowing line.
 */
function resultComponent(rows: (width: number) => string[]): Component {
	let cachedWidth = -1;
	let cached: string[] = [];
	return {
		render(width: number): string[] {
			if (cachedWidth === width && cached.length > 0) return cached;
			cached = rows(Math.max(20, width - OUTPUT_PAD)).map((line) => truncateToWidth(line, width, "…"));
			cachedWidth = width;
			return cached;
		},
		invalidate() {
			cachedWidth = -1;
			cached = [];
		},
	};
}

function resultBlock(headline: string, rest: string[], theme: Theme): Component {
	const first = `${RESULT_INDENT}${headline}`;
	return resultComponent(() => [first, ...rest.map((line) => `${RESULT_CONTINUATION}${line}`)]);
}

function indentDiff(lines: string[]): string[] {
	return lines.map((line) => `${RESULT_CONTINUATION}${line}`);
}

function callRow(label: string, target: string, suffix: string, theme: Theme): Component {
	const text = `${theme.fg("success", BULLET)} ${theme.bold(label)}${theme.fg("accent", `(${target})`)}${suffix}`;
	return new Text(text, 0, 0);
}

/** Shared edit/write diff card: summary row, the diff, and an expand hint while collapsed. */
function diffCard(
	rows: DiffRow[],
	options: { path: string | undefined; theme: Theme; expanded: boolean; verb: string },
): Component {
	const summary = formatSummary(summarizeDiff(rows));
	const headline = summary
		? `${options.verb} ${fileLabel(options.path)} (${summary})`
		: `${options.verb} ${fileLabel(options.path)} (no line changes)`;
	const first = `${RESULT_INDENT}${options.theme.fg("muted", headline)}`;
	return resultComponent((width) => [
		first,
		...indentDiff(
			renderDiff(rows, {
				width: Math.max(20, width - RESULT_CONTINUATION.length),
				filePath: options.path,
				expanded: options.expanded,
				collapsedLines: COLLAPSED_DIFF_LINES,
				theme: options.theme,
			}),
		),
	]);
}

function editDiffRows(details: EditToolDetails | undefined, args: EditArgs): DiffRow[] {
	const diff = typeof details?.diff === "string" ? details.diff : "";
	if (diff.trim()) {
		const rows = parseDiff(diff);
		if (rows.length > 0) return rows;
	}
	// No diff in details yet (streaming, or an older build): show the requested edits as removals/additions.
	const rows: DiffRow[] = [];
	for (const edit of args.edits ?? []) {
		for (const line of String(edit.oldText ?? "").split("\n")) {
			rows.push({ kind: "remove", lineNumber: null, content: line });
		}
		for (const line of String(edit.newText ?? "").split("\n")) {
			rows.push({ kind: "add", lineNumber: null, content: line });
		}
	}
	return rows;
}

function textOf(result: { content?: unknown }): string {
	if (!Array.isArray(result.content)) return "";
	const first = result.content.find(
		(block): block is { type: "text"; text: string } =>
			Boolean(block) && typeof block === "object" && (block as { type?: unknown }).type === "text",
	);
	return first?.text ?? "";
}

/** Tail of a long output, keeping whole lines. */
function tail(text: string, limit: number): { lines: string[]; hidden: number } {
	const lines = text.split("\n").filter((line, index, all) => !(index === all.length - 1 && line === ""));
	if (lines.length <= limit) return { lines, hidden: 0 };
	return { lines: lines.slice(-limit), hidden: lines.length - limit };
}

function bashResult(result: { details?: unknown; content?: unknown }, options: ToolRenderResultOptions, theme: Theme): Component {
	const progress = String(textOf(result)).trim();
	if (options.isPartial) {
		return resultBlock(theme.fg("muted", `Running${progress ? ` ${oneLine(progress, 60)}` : ""}…`), [], theme);
	}
	const details = result.details as BashToolDetails | undefined;
	const { lines, hidden } = tail(String(textOf(result)), options.expanded ? Number.POSITIVE_INFINITY : COLLAPSED_OUTPUT_LINES);
	const body = lines.map((line) => theme.fg("dim", line));
	if (hidden > 0) body.unshift(theme.fg("muted", `… ${hidden} earlier line${hidden === 1 ? "" : "s"}`));
	const note = details?.truncation?.truncated ? theme.fg("warning", " (output truncated)") : "";
	const headline = options.isPartial ? theme.fg("muted", "Running…") : theme.fg("muted", "Output") + note;
	return resultBlock(headline, body, theme);
}

function readResult(result: { details?: unknown; content?: unknown }, options: ToolRenderResultOptions, theme: Theme): Component {
	const details = result.details as ReadToolDetails | undefined;
	const text = String(textOf(result));
	const lineCount = text ? text.split("\n").length : 0;
	const truncated = details?.truncation?.truncated
		? theme.fg("warning", ` (truncated from ${details.truncation.totalLines ?? "?"} lines)`)
		: "";
	const headline = `${theme.fg("muted", countLabel(lineCount, "line"))}${truncated}`;
	if (!options.expanded) return resultBlock(headline, [], theme);
	const { lines, hidden } = tail(text, 20);
	const body = lines.map((line) => theme.fg("dim", line));
	if (hidden > 0) body.unshift(theme.fg("muted", `… ${hidden} earlier line${hidden === 1 ? "" : "s"}`));
	return resultBlock(headline, body, theme);
}

/**
 * Renderers for the four tools where a Claude Code card reads better than the default shell.
 * `next()` is kept for the fallback so other resolvers still get a chance at these names first.
 */
export function createToolRenderers(): ToolRendererResolver {
	return (toolName, next) => {
		if (!["edit", "write", "bash", "read"].includes(toolName)) return next();
		const inherited = next();
		if (inherited?.renderShell === "self") return inherited; // Someone else owns the framing.

		switch (toolName) {
			case "edit":
				return {
					...inherited,
					renderCall(rawArgs: unknown, theme: Theme): Component {
						const args = (rawArgs ?? {}) as EditArgs;
						const count = args.edits?.length ?? 0;
						const suffix = count > 1 ? theme.fg("dim", ` ${countLabel(count, "edit")}`) : "";
						return callRow("Update", oneLine(args.path, 60), suffix, theme);
					},
					renderResult(result, options, theme, context): Component {
						const args = (context.args ?? {}) as EditArgs;
						const rows = editDiffRows(result.details as EditToolDetails | undefined, args);
						return diffCard(rows, {
							path: args.path,
							theme,
							expanded: options.expanded,
							verb: "Updated",
						});
					},
				};
			case "write":
				return {
					...inherited,
					renderCall(rawArgs: unknown, theme: Theme): Component {
						const args = (rawArgs ?? {}) as WriteArgs;
						return callRow("Write", oneLine(args.path, 60), "", theme);
					},
					renderResult(result, options, theme, context): Component {
						const args = (context.args ?? {}) as WriteArgs;
						const rows = rowsForContent(String(args.content ?? ""));
						return diffCard(rows, {
							path: args.path,
							theme,
							expanded: options.expanded,
							verb: "Wrote",
						});
					},
				};
			case "bash":
				return {
					...inherited,
					renderCall(rawArgs: unknown, theme: Theme): Component {
						const args = (rawArgs ?? {}) as BashArgs;
						const timeout = args.timeout ? theme.fg("dim", ` (timeout ${args.timeout}s)`) : "";
						return new Text(
							`${theme.fg("success", BULLET)} ${theme.bold("Bash")}${theme.fg("accent", `(${oneLine(args.command, 70)})`)}${timeout}`,
							0,
							0,
						);
					},
					renderResult(result, options, theme): Component {
						return bashResult(result as { details?: unknown; content?: unknown }, options, theme);
					},
				};
			case "read":
				return {
					...inherited,
					renderCall(rawArgs: unknown, theme: Theme): Component {
						const args = (rawArgs ?? {}) as ReadArgs;
						const range =
							args.offset || args.limit
								? theme.fg("dim", ` ${args.offset ?? 0}-${(args.offset ?? 0) + (args.limit ?? 0)}`)
								: "";
						return callRow("Read", oneLine(args.path, 60), range, theme);
					},
					renderResult(result, options, theme): Component {
						return readResult(result as { details?: unknown; content?: unknown }, options, theme);
					},
				};
			default:
				return next();
		}
	};
}
