import { AssistantMessageComponent, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	Spacer,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { getContainerPrototype, toolDefinitions } from "../../compat/pi-internals.ts";
import { config } from "../../config/config.ts";
import {
	contentRowRange,
	hasVisibleText,
	type ImageRowKind,
	imageBlockRows,
	imagePlacement,
	stripAnsi,
	stripBackgroundAnsi,
	stripLeadingStatusIcon,
} from "../../utils/ansi-text.ts";
import { walkComponentTree } from "../../utils/component-tree.ts";
import {
	TOOL_GROUPING_GENERATION_KEY as GENERATION_KEY,
	TOOL_GROUPING_PARENT_KEY as PARENT_KEY,
	TOOL_GROUPING_PATCH_KEY as PATCH_KEY,
	patchRegistry,
} from "../../utils/patch-keys.ts";
import { TOOL_LOADING_INTERVAL_MS, toolLoadingIcon } from "../../utils/tool-loading-icon.ts";
import { getToolMouseTui } from "../mouse/scroll.ts";
import {
	isAskUserTool,
	type AskUserAnswer,
	askUserAnswers,
	askUserAnswerText,
} from "./ask-user-question.ts";
import {
	CODEMODE_TOOL_NAME,
	codemodeCalls,
	codemodeOutputLineCount,
	codemodeSummaryParts,
} from "./codemode.ts";
import { mcpToolTitle } from "./mcp-title.ts";
import {
	collapseHintText,
	humanizeToolLabel,
	isToolTuiFullscreen,
	renderToolSummary,
	SHELL_TOOL_NAMES,
	showMoreHintText,
	type ToolCallSummary,
	toolCallSummary,
} from "./names.ts";
import {
	formatToolDuration,
	headTruncateToWidth,
	outputLineCount,
	resultBodyLines,
	toolViewportWidth,
} from "./result.ts";
import {
	AGENT_TOOL_NAME,
	isSubagentNotificationComponent,
	subagentNotificationItems,
} from "./subagent-notification.ts";
import { isLiveToolCall, TOOL_CARD_BG_SLOT, toolCardStatus } from "./tool-state.ts";

const NON_GROUPABLE = new Set(["edit", "write", "apply_patch"]);

type Patch = {
	owner: object;
	active: boolean;
	prototype: any;
	original: { addChild: Function; removeChild: Function; clear: Function };
	installed: { addChild: Function; removeChild: Function; clear: Function };
	groups: Set<ToolGroupComponent>;
	enabled: () => boolean;
	generation: number;
	lastEnabled: boolean;
	theme?: any;
	animationTimer: ReturnType<typeof setTimeout> | null;
};

function toolName(tool: any): string {
	const definitions = toolDefinitions(tool);
	return String(tool?.toolName ?? definitions.extension?.name ?? "tool");
}

/**
 * Title: MCP tools use the real tool name exposed by the adapter; others fall back to humanized tool name.
 */
function toolTitle(tool: any): string {
	const name = toolName(tool);
	const definitions = toolDefinitions(tool);
	return (
		mcpToolTitle({
			toolName: name,
			definition: definitions.extension ?? definitions.builtIn,
		}) ?? humanizeToolLabel(name)
	);
}

function isGroupableTool(value: unknown): boolean {
	return value instanceof ToolExecutionComponent && !NON_GROUPABLE.has(toolName(value));
}

/** Groupable items: tools or subagent completion notifications (display items only, not tool executions). */
function isGroupable(value: unknown): boolean {
	return isGroupableTool(value) || isSubagentNotificationComponent(value);
}

function isIgnorable(value: unknown): boolean {
	if (value instanceof Spacer) return true;
	if (!(value instanceof AssistantMessageComponent)) return false;
	const children = (value as any).contentContainer?.children;
	return Array.isArray(children) && children.length === 0;
}

function previousSibling(
	children: any[],
	start: number,
): { child: any; index: number } | undefined {
	let skipped = 0;
	for (let index = start; index >= 0; index--) {
		const child = children[index];
		if (isIgnorable(child) && skipped < 3) {
			skipped++;
			continue;
		}
		return { child, index };
	}
	return undefined;
}

export type ToolStatus = "pending" | "success" | "error";

type Fg = (color: string, text: string) => string;

function themeFg(theme: any): Fg {
	return (color, text) => theme?.fg?.(color, text) ?? text;
}

/**
 * One display row inside a group: one item per tool, or one item per agent in a subagent notification.
 * The group handles counting, tree indentation, and expand-state forwarding; each item supplies its own summary and expanded rows.
 */
export type GroupDisplayItem = {
	/** Identity used by the group header to check if all items are the same kind: raw tool name or notification type. */
	name: string;
	/** Display label used in the group header tool list and child rows. */
	label: string;
	status: ToolStatus;
	/** Collapsed row body (placed after branch and status icon); `width` is remaining available width. */
	summary(width: number, theme: any): string;
	/**
	 * Expanded rows: first row follows branch + status icon, remaining rows are continuations.
	 * `width` is inner panel width (including branch prefix). Return the same array reference when inputs are unchanged (expanded cache compares by reference).
	 */
	expandedRows(width: number, theme: any): string[];
	/** Inner card corresponding to these rows when expanded; when absent, clicks on these rows belong to the group itself (collapsing the group). */
	hitTarget?: unknown;
	/** Drop cached rows for this item (e.g. recolor after theme change); forwarded on group invalidate. */
	invalidate?(): void;
};

function status(tool: any): ToolStatus {
	return toolCardStatus(tool);
}

function statusIcon(value: ToolStatus): string {
	if (value === "success") return "✓";
	if (value === "error") return "✗";
	return toolLoadingIcon();
}

/** Queued or running rows: spinner advances per frame, so the group card must tick along. */
function isAnimatingTool(tool: any): boolean {
	if (status(tool) !== "pending") return false;
	return Boolean(tool?.executionStarted) || isLiveToolCall(tool?.toolCallId);
}

function scheduleGroupAnimation(patch: Patch): void {
	if (patch.animationTimer || !patch.active) return;
	patch.animationTimer = setTimeout(() => {
		patch.animationTimer = null;
		if (!patch.active) return;
		let needsRender = false;
		for (const group of patch.groups) {
			if ((group.children as any[]).some(isAnimatingTool)) {
				group.invalidate();
				// ToolGroupComponent is not a ToolExecutionComponent, so its invalidate() does not request a render;
				// without this, the spinner only advances when something else triggers a render (appearing frozen under parallel tools).
				needsRender = true;
			}
		}
		if (needsRender) requestAnimationRender(patch);
	}, TOOL_LOADING_INTERVAL_MS);
	patch.animationTimer.unref?.();
}

/** Borrow `ui.requestRender` from a child tool card; fall back to the extension's held TUI slot if missing. */
function requestAnimationRender(patch: Patch): void {
	for (const group of patch.groups) {
		const ui = (group.children as any[]).find(
			(tool) => typeof tool?.ui?.requestRender === "function",
		)?.ui;
		if (ui) {
			ui.requestRender();
			return;
		}
	}
	getToolMouseTui()?.requestRender?.();
}

/** Drop blank lines while keeping inline image anchor lines and their occupied blank rows so terminal images don't overwrite subsequent rows. */
function visibleLines(lines: string[]): string[] {
	const keep = new Set<number>();
	for (let index = 0; index < lines.length; index++) {
		const placement = imagePlacement(lines[index]);
		if (!placement) {
			// Zero-width mouse-hit APC markers also count as empty: stripping CSI alone would retain blank lines before images.
			if (hasVisibleText(lines[index])) keep.add(index);
			continue;
		}
		const start = placement.grows === "up" ? index - placement.rows + 1 : index;
		const end = placement.grows === "down" ? index + placement.rows - 1 : index;
		for (let row = Math.max(0, start); row <= Math.min(lines.length - 1, end); row++) {
			keep.add(row);
		}
	}
	return lines.filter((_line, index) => keep.has(index));
}

function stripLeadingSpaces(line: string, count: number): string {
	let offset = 0;
	let removed = 0;
	let ansi = "";
	while (offset < line.length) {
		const control = line.slice(offset).match(/^\x1b\[[0-?]*[ -/]*[@-~]/)?.[0];
		if (control) {
			ansi += control;
			offset += control.length;
			continue;
		}
		if (removed < count && line[offset] === " ") {
			removed++;
			offset++;
			continue;
		}
		break;
	}
	return ansi + line.slice(offset);
}

/** Build a full-width background row for `slot`; `bgAnsiOverride` can replace the background ANSI (e.g. for highlight). */
export function paddedBackgroundRow(
	theme: any,
	slot: string,
	content: string,
	width: number,
	bgAnsiOverride?: string,
): string {
	const innerWidth = Math.max(0, width - 2);
	const plain = stripBackgroundAnsi(content);
	// Skip truncateToWidth when it already fits: while it returns unchanged when within width, lines with SGR
	// still take the slow grapheme-splitting path (~30us/line), which dominates per-frame expanded panel painting.
	const clipped =
		visibleWidth(plain) <= innerWidth ? plain : truncateToWidth(plain, innerWidth, "");
	const row = ` ${clipped}${" ".repeat(Math.max(0, innerWidth - visibleWidth(clipped)))} `;
	const bgAnsi = bgAnsiOverride || backgroundAnsi(theme, slot);
	const stable = bgAnsi ? row.replace(/\x1b\[(?:0)?m/g, (reset) => reset + bgAnsi) : row;
	if (!bgAnsi) return typeof theme?.bg === "function" ? theme.bg(slot, stable) : row;
	return `${bgAnsi}${stable}\x1b[49m`;
}

function backgroundAnsi(theme: any, slot: string): string {
	if (typeof theme?.bg !== "function") return "";
	return theme.getBgAnsi?.(slot) || theme.bg(slot, "").match(/^\x1b\[[0-?]*[ -/]*[@-~]/)?.[0] || "";
}

/**
 * One row of an inline image block inside an expanded card.
 *
 * Fullscreen (alt-screen) renderer draws text first and images last, so filler rows
 * can carry tree rails and background: filler rows paint full-width background, while
 * anchor rows erase the line with ECH in the background color (no cursor move/chars)
 * before writing prefix and image sequence so the right side of the first image row has background too.
 * Main-screen renderer reserves lines via "anchor + consecutive zero-width rows", so fillers must be empty and anchors omit background.
 */
export function imageBackgroundRow(
	theme: any,
	slot: string,
	content: string,
	kind: ImageRowKind,
	width: number,
): string {
	if (kind === "filler") {
		return isToolTuiFullscreen() ? paddedBackgroundRow(theme, slot, content, width) : "";
	}
	// Consistent with regular background rows: keep 1-cell left margin so image aligns with body text above.
	const row = ` ${content}`;
	const bgAnsi = isToolTuiFullscreen() ? backgroundAnsi(theme, slot) : "";
	if (!bgAnsi) return row;
	const stable = row.replace(/\x1b\[(?:0)?m/g, (reset) => reset + bgAnsi);
	return `${bgAnsi}\x1b[${Math.max(1, width)}X${stable}\x1b[49m`;
}

function toolSummary(tool: any): ToolCallSummary {
	return toolCallSummary(toolName(tool), tool?.args ?? {}, {
		title: toolTitle(tool),
		variant: "grouping",
		cwd: tool?.cwd,
	});
}

/**
 * Collapsed row for `codemode`: once a result exists, report stats for that call
 * (matching single-card summary phrasing) so multiple code previews in one card remain distinguishable.
 * Falls back to code preview before a result arrives.
 */
/**
 * Collapsed row for `ask_user_question`: once a result exists, show `Question -> Answer`,
 * collapsing multiple questions into one line with remaining count. Falls back to question preview before result.
 */
function askUserResultSummary(tool: any): ToolCallSummary | undefined {
	if (!isAskUserTool(toolName(tool)) || !tool?.result) return undefined;
	const answers = askUserAnswers(tool.result)
		.map((answer: AskUserAnswer, index: number) => ({ answer, index }))
		.sort((left, right) => {
			const leftIndex = Number(left.answer.questionIndex);
			const rightIndex = Number(right.answer.questionIndex);
			const leftMissing = !Number.isFinite(leftIndex);
			const rightMissing = !Number.isFinite(rightIndex);
			if (leftMissing || rightMissing) {
				if (leftMissing !== rightMissing) return leftMissing ? 1 : -1;
				return left.index - right.index;
			}
			return leftIndex - rightIndex;
		})
		.map((entry) => entry.answer);
	if (answers.length === 0) {
		const label = tool.result?.details?.cancelled === true ? "Declined" : "Done";
		return { main: toolTitle(tool), detail: "", payload: label };
	}
	const first = answers[0]!;
	const question = String(first.question ?? "").trim() || "Question";
	const more = answers.length > 1 ? ` (+${answers.length - 1})` : "";
	return {
		main: toolTitle(tool),
		detail: "",
		payload: `${question} -> ${askUserAnswerText(first)}${more}`,
	};
}

function codemodeResultSummary(tool: any): ToolCallSummary | undefined {
	if (toolName(tool) !== CODEMODE_TOOL_NAME || !tool?.result) return undefined;
	const parts = codemodeSummaryParts(
		codemodeCalls(tool.result),
		codemodeOutputLineCount(tool.result),
		tool?.isPartial === true,
	);
	return { main: toolTitle(tool), detail: "", payload: parts.join(" · ") };
}

/**
 * Tail for shell rows inside a group: duration only (`· 12.4s`). Output and error text
 * are inspected when expanded; failures show ✗ on the row and failed count in the header.
 * Reads `result.durationMs` (same value as single-card render context); omitted while running before it's available.
 */
function shellResultTail(
	tool: any,
	fg: (color: string, text: string) => string,
	toolStatus: ToolStatus,
): string {
	if (!SHELL_TOOL_NAMES.has(toolName(tool)) || tool?.result == null) return "";
	// Show live output line count on the glance row while bash is running (reads partial result directly, no cross-frame lag).
	if (
		config.liveToolPreview !== false &&
		toolStatus === "pending" &&
		toolName(tool) === "bash" &&
		(tool as any)?.executionStarted
	) {
		const liveTotal = outputLineCount((tool as any)?.result);
		if (liveTotal > 0) return ` ${fg("dim", `· ${liveTotal} lines`)}`;
	}
	if (toolStatus === "pending") return "";
	const durationMs = tool.result?.durationMs;
	const duration =
		typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0
			? formatToolDuration(durationMs)
			: "";
	return duration ? ` ${fg("dim", `· ${duration}`)}` : "";
}

/**
 * Collapsed row output note: `· 12 lines` / `· 3 matches` / `· no files`, plus `· 1.2s` for slow calls.
 * Reliable only for built-in read/search tools; MCP and extension result formats vary, so omit rather than misreport.
 */
const RESULT_NOTE_TOOL_NAMES = new Set(["read", "grep", "find", "ls"]);

function resultNoteTail(tool: any, fg: Fg): string {
	if (tool?.result == null || tool.result.isError === true) return "";
	const name = toolName(tool).toLowerCase();
	if (!RESULT_NOTE_TOOL_NAMES.has(name)) return "";
	const lines = resultBodyLines(tool.result);
	const text = lines.join("\n").trim();
	const parts: string[] = [];
	if (name === "grep" && text === "No matches found") {
		parts.push("no matches");
	} else if (name === "find" && /^No files found/.test(text)) {
		parts.push("no files");
	} else if (name === "ls" && text === "(empty directory)") {
		parts.push("empty");
	} else {
		// In grep context mode, one match spans multiple lines (match `path:N:`, context `path-N-`);
		// count match lines only, falling back to non-empty lines if the format doesn't match.
		const matches = name === "grep" ? lines.filter((line) => /:\d+:/.test(line)).length : 0;
		const count = matches || lines.filter((line) => line.trim() !== "").length;
		if (count > 0) {
			const [singular, plural] =
				name === "grep"
					? ["match", "matches"]
					: name === "find"
						? ["file", "files"]
						: name === "ls"
							? ["entry", "entries"]
							: ["line", "lines"];
			parts.push(`${count} ${count === 1 ? singular : plural}`);
		}
	}
	// Large file reads / repo searches may exceed 1s; omit duration on fast calls to avoid cluttering every row.
	const durationMs = tool.result?.durationMs;
	if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 1_000) {
		parts.push(formatToolDuration(durationMs));
	}
	return parts.length ? ` ${fg("dim", `· ${parts.join(" · ")}`)}` : "";
}

/** Max width worth spending on `detail` (offset/limit, taskId, etc.); yield it when primary args need space. */
const MIN_MAIN_WIDTH_WITH_DETAIL = 30;

/** Columns actually needed by the primary summary: `prefix + value` for paths, `main` otherwise. */
function mainSummaryWidth(summary: ToolCallSummary): number {
	return summary.path
		? visibleWidth(summary.path.prefix) + 1 + visibleWidth(summary.path.value)
		: visibleWidth(summary.main);
}

/** Child tool collapsed row body: shared summary styling inside groups. */
function toolSummaryText(tool: any, toolStatus: ToolStatus, width: number, fg: Fg): string {
	const summary = askUserResultSummary(tool) ?? codemodeResultSummary(tool) ?? toolSummary(tool);
	const result =
		agentResultTail(tool, fg) + resultNoteTail(tool, fg) + shellResultTail(tool, fg, toolStatus);
	const resultWidth = visibleWidth(result);
	const detailWidth = visibleWidth(summary.detail);
	// On narrow screens, drop `detail` (offset=/limit=) first to preserve the path or command itself.
	// Don't enforce the 30-col floor on short primary args (`a.ts`); only ensure the primary itself fits.
	const mainBudget = Math.min(MIN_MAIN_WIDTH_WITH_DETAIL, mainSummaryWidth(summary));
	const showDetail = summary.detail.length > 0 && width - detailWidth - resultWidth >= mainBudget;
	const detail = showDetail ? fg("dim", summary.detail) : "";
	const mainWidth = Math.max(0, width - (showDetail ? detailWidth : 0) - resultWidth);
	return `${renderToolSummary(summary, mainWidth, fg)}${detail}${result}`;
}

/**
 * Agent collapsed row tail: `-> Running in background · ID: xxx`. Follows ask_user_question's
 * `Question -> Answer` convention: puts background status after payload to save a `⎿` line.
 */
function agentResultTail(tool: any, fg: Fg): string {
	if (toolName(tool).toLowerCase() !== AGENT_TOOL_NAME.toLowerCase() || !tool?.result) return "";
	const details = tool.result.details;
	if (details?.status !== "background") return "";
	const agentId = details.agentId ? ` ID: ${details.agentId}` : "";
	return ` ${fg("dim", "\u2192")} ${fg("dim", `Running in background${agentId}`)}`;
}

/** Raw paint -> expanded rows with status icon and outer indent stripped; reused when paint reference is unchanged. */
const expandedToolRowsCache = new WeakMap<string[], string[]>();

function expandedToolRows(tool: any, width: number): string[] {
	const paint = tool.render?.(width);
	if (!Array.isArray(paint)) return [toolSummary(tool).main];
	const cached = expandedToolRowsCache.get(paint);
	if (cached) return cached;
	const rendered = visibleLines(paint);
	// The group prefix supplies the first line's status icon, so strip it from the child row.
	const stripIcon = (line: string) =>
		stripLeadingStatusIcon(line)
			.replace(/^ +/, "")
			.replace(/^((?:\x1b\[[0-?]*[ -/]*[@-~])*) +/, "$1");
	// If stripping leaves nothing (child first row was icon-only), drop it and strip the new first row:
	// keeping it would leave a blank `├ ✓` line and stack two icons on the title row.
	while (rendered.length) {
		rendered[0] = stripIcon(rendered[0]);
		if (hasVisibleText(rendered[0])) break;
		rendered.shift();
	}
	const rows = rendered.length
		? // Continuation lines strip only outer Box's 1-space left pad, keeping Input/Output relative indent
			alignImageAnchors(
				rendered.map((line, index) => (index === 0 ? line : stripLeadingSpaces(line, 1))),
			)
		: [toolSummary(tool).main];
	expandedToolRowsCache.set(paint, rows);
	return rows;
}

/** Indent image anchor lines to match the previous body line so images left-align with Output text rather than touching the rail. */
function alignImageAnchors(rows: string[]): string[] {
	let indent = "";
	return rows.map((line) => {
		if (imagePlacement(line)) return indent + line;
		if (hasVisibleText(line)) indent = /^ */.exec(stripAnsi(line))?.[0] ?? "";
		return line;
	});
}

function toolItem(tool: any): GroupDisplayItem {
	const toolStatus = status(tool);
	return {
		name: toolName(tool),
		label: toolTitle(tool),
		status: toolStatus,
		summary: (width, theme) => toolSummaryText(tool, toolStatus, width, themeFg(theme)),
		expandedRows: (width) => expandedToolRows(tool, width),
		hitTarget: tool,
	};
}

function groupItems(children: readonly unknown[]): GroupDisplayItem[] {
	return children.flatMap((child) => subagentNotificationItems(child) ?? [toolItem(child)]);
}

/** Collapsed group row: `├/└` + status icon + item summary. */
function collapsedGroupLine(
	item: GroupDisplayItem,
	last: boolean,
	theme: any,
	width: number,
): string {
	const fg = themeFg(theme);
	const color = item.status === "pending" ? "dim" : item.status;
	const prefix = ` ${fg("dim", last ? "└" : "├")} ${fg(color, statusIcon(item.status))} `;
	const rowWidth = toolViewportWidth(width);
	const room = Math.max(0, rowWidth - visibleWidth(prefix));
	return truncateToWidth(`${prefix}${item.summary(room, theme)}`, rowWidth, "");
}

/** Row containing only tree rails and whitespace: a rendered blank rail line that already acts as a separator. */
function isBlankRail(line: string): boolean {
	return /^[\s│]*$/.test(stripAnsi(line));
}

/**
 * Leave one blank line between items to separate the previous Output from the next tool row; omit after last item.
 * Items that already end with a blank rail line (subagent notification cards) don't add a second blank line.
 * Trailing blank lines on the last item are excluded from card height (except inline image filler rows; see contentRowRange).
 */
function panelRows(rows: string[], last: boolean): string[] {
	if (!last) {
		return rows.length && isBlankRail(rows[rows.length - 1]) ? rows : [...rows, ""];
	}
	const end = Math.max(1, contentRowRange(rows).last + 1);
	return end >= rows.length ? rows : rows.slice(0, end);
}

type GroupHeaderCounts = { pending: number; success: number; error: number };

/** Group header counts: `2 done · 1 failed`. Returns empty string when no counts exist. */
function groupCountText(
	counts: GroupHeaderCounts,
	fg: (color: string, text: string) => string,
): string {
	return (["pending", "success", "error"] as const)
		.filter((key) => counts[key])
		.map((key) => {
			const label = key === "pending" ? "running" : key === "success" ? "done" : "failed";
			const color = key === "pending" ? "dim" : key;
			return `${fg(color, String(counts[key]))} ${label}`;
		})
		.join(` ${fg("dim", "·")} `);
}

/** Group header dot color: `error` if any failed, else `pending` if any running, else `success`. */
function groupOverallStatus(counts: GroupHeaderCounts): ToolStatus {
	return counts.error ? "error" : counts.pending ? "pending" : "success";
}

/**
 * Group header total duration: sum of known tool `durationMs` values (matching pi-tidy;
 * subagent notifications have no duration). Omitted while running or under 1s (`300ms` is noise).
 */
function groupDurationText(
	children: readonly unknown[],
	counts: GroupHeaderCounts,
	fg: (color: string, text: string) => string,
): string {
	if (counts.pending > 0) return "";
	let total = 0;
	let known = 0;
	for (const child of children as any[]) {
		const ms = child?.result?.durationMs;
		if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) {
			total += ms;
			known++;
		}
	}
	if (known === 0 || total < 1_000) return "";
	return ` ${fg("dim", "·")} ${fg("dim", formatToolDuration(total))}`;
}

/**
 * Group header tool list: uses the same humanized labels as single-group titles and child rows,
 * always including counts (even `×1`). Identical display labels merge into one entry to avoid
 * duplicates like `MCP call×1, MCP call×1`.
 */
function toolNameList(items: readonly GroupDisplayItem[]): string {
	const counts = new Map<string, number>();
	for (const { label } of items) {
		counts.set(label, (counts.get(label) ?? 0) + 1);
	}
	return [...counts]
		.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
		.map(([label, count]) => `${label}×${count}`)
		.join(", ");
}

let nextGroupId = 1;

type SettledGroupCache = {
	width: number;
	hover: boolean;
	theme: unknown;
	fullscreen: boolean;
	children: readonly unknown[];
	args: unknown[];
	results: unknown[];
	/** Partial (streaming) results also count as changes: matches pi-pretty's dual result/isPartial key. */
	partials: boolean[];
	lines: string[];
};

type ExpandedGroupCache = {
	width: number;
	hover: boolean;
	theme: unknown;
	fullscreen: boolean;
	/** Background slot participates in cache hit check so expanded groups re-tint after config changes. */
	bgSlot: string;
	paints: readonly unknown[];
	lines: string[];
};

export class ToolGroupComponent extends Container {
	readonly toolCallId = `ccstyle-tool-group-${nextGroupId++}`;
	readonly toolName = "Tool group";
	private _expanded = false;
	/** Whether the group is expanded (read-only; for tests and external state readers). */
	get expanded(): boolean {
		return this._expanded;
	}
	private hintHovered = false;
	private readonly patch: Patch;
	/** Cache settled + collapsed groups only; pending groups recompute each frame. */
	private settledCache: SettledGroupCache | undefined;
	/** Expanded group: reuse full card lines when child tool paint references are unchanged. */
	private expandedPaintCache: ExpandedGroupCache | undefined;

	constructor(patch: Patch) {
		super();
		this.patch = patch;
		patch.groups.add(this);
	}

	private clearPaintCache(): void {
		this.settledCache = undefined;
		this.expandedPaintCache = undefined;
	}

	addTool(tool: any): void {
		this.clearPaintCache();
		this.children.push(tool);
		tool[PARENT_KEY] = this;
	}

	releaseTools(): any[] {
		this.clearPaintCache();
		const tools = [...this.children];
		this.children.length = 0;
		this.patch.groups.delete(this);
		return tools;
	}

	removeTool(tool: any): void {
		this.clearPaintCache();
		const index = this.children.indexOf(tool);
		if (index >= 0) this.children.splice(index, 1);
		if (tool?.[PARENT_KEY] === this) delete tool[PARENT_KEY];
	}

	setExpanded(expanded: boolean): void {
		if (this._expanded !== expanded) this.clearPaintCache();
		this._expanded = expanded;
		for (const tool of this.children)
			(tool as Component & { setExpanded?: (expanded: boolean) => void }).setExpanded?.(expanded);
	}

	setHintHovered(hovered: boolean): void {
		if (this.hintHovered !== hovered) this.clearPaintCache();
		this.hintHovered = hovered;
	}

	/**
	 * Locate the inner component by local row when expanded (`null` = row belongs to the group itself: blank/header/footer).
	 * Line counting matches `render`: `width - 2` plus blank-line filtering.
	 */
	childAtRow(localRow: number, width: number): { component: any; row: number } | null {
		if (!this._expanded || localRow < 2) return null;
		let offset = 2;
		const items = groupItems(this.children);
		for (let index = 0; index < items.length; index++) {
			const item = items[index];
			let lineCount = 1;
			try {
				const rows = item.expandedRows(Math.max(1, width - 2), this.patch.theme);
				lineCount = Math.max(1, panelRows(rows, index === items.length - 1).length);
			} catch {
				lineCount = 1;
			}
			if (localRow < offset + lineCount) {
				return item.hitTarget ? { component: item.hitTarget, row: localRow - offset } : null;
			}
			offset += lineCount;
		}
		return null;
	}

	invalidate(): void {
		this.clearPaintCache();
		for (const tool of this.children) tool.invalidate?.();
		for (const item of groupItems(this.children)) item.invalidate?.();
	}

	private settledCacheHit(width: number): string[] | undefined {
		const cache = this.settledCache;
		if (!cache || this._expanded) return;
		if (
			cache.width !== width ||
			cache.hover !== this.hintHovered ||
			cache.theme !== this.patch.theme ||
			cache.fullscreen !== isToolTuiFullscreen()
		) {
			return;
		}
		const tools = this.children as any[];
		if (cache.children.length !== tools.length) return;
		for (let i = 0; i < tools.length; i++) {
			const tool = tools[i];
			if (
				cache.children[i] !== tool ||
				cache.args[i] !== tool?.args ||
				cache.results[i] !== tool?.result ||
				cache.partials[i] !== Boolean(tool?.isPartial) ||
				(!isSubagentNotificationComponent(tool) && status(tool) === "pending")
			) {
				return;
			}
		}
		return cache.lines;
	}

	private storeSettledCache(width: number, lines: string[]): void {
		this.settledCache = {
			width,
			hover: this.hintHovered,
			theme: this.patch.theme,
			fullscreen: isToolTuiFullscreen(),
			children: [...this.children],
			args: (this.children as any[]).map((tool) => tool?.args),
			results: (this.children as any[]).map((tool) => tool?.result),
			partials: (this.children as any[]).map((tool) => Boolean(tool?.isPartial)),
			lines,
		};
	}

	render(width: number): string[] {
		const cached = this.settledCacheHit(width);
		if (cached) return cached;
		const theme = this.patch.theme;
		const fg = themeFg(theme);
		const items = groupItems(this.children);
		const counts = { pending: 0, success: 0, error: 0 };
		// Count by display rows in the group header: each agent in a notification counts as 1 row
		// (matching 1 row per tool to avoid misleading counts like "5 done = 4 tools + 1 notification").
		for (const item of items) counts[item.status]++;
		const countText = groupCountText(counts, fg);
		const names = new Set(items.map((item) => item.name));
		const label = names.size === 1 ? items[0].label : "Multiple Tools";
		const overall = groupOverallStatus(counts);
		if ((this.children as any[]).some(isAnimatingTool)) scheduleGroupAnimation(this.patch);
		const overallColor = overall === "pending" ? "dim" : overall;
		// Keep the dot dim; hover only highlights the clickable text.
		const hintText = this._expanded ? collapseHintText() : showMoreHintText();
		const hint = `${fg("dim", "·")} ${fg(this.hintHovered ? "text" : "dim", hintText)}`;
		const rowWidth = toolViewportWidth(width);
		// Tool list yields to the expand hint: if the hint were truncated, the mouse layer
		// could not find `click to show more` at line end and narrow cards would become unclickable.
		// Truncated names remain fully visible in child rows.
		const baseHead = ` ${fg(overallColor, "●")} ${label}: ${countText}`;
		const duration = groupDurationText(this.children, counts, fg);
		const tail = ` ${hint}`;
		// On narrow screens, drop total duration before the tool list: the expand hint is the mouse hit anchor and must never be squeezed out.
		const head =
			visibleWidth(baseHead) + visibleWidth(duration) + visibleWidth(tail) <= rowWidth
				? `${baseHead}${duration}`
				: baseHead;
		const listRoom = rowWidth - visibleWidth(head) - visibleWidth(tail) - 3;
		// Omit the list entirely if even one tool name won't fit (degrading to `· …` just bloats the line).
		const nameList =
			names.size > 1 && listRoom >= 4
				? ` ${fg("dim", `· ${headTruncateToWidth(toolNameList(items), listRoom)}`)}`
				: "";
		const lines = ["", truncateToWidth(`${head}${nameList}${tail}`, rowWidth, "")];
		const total = items.length;
		if (!this._expanded) {
			for (let index = 0; index < total; index++) {
				lines.push(collapsedGroupLine(items[index], index === total - 1, theme, width));
			}
			if (counts.pending === 0) this.storeSettledCache(width, lines);
			return lines;
		}
		// Use error background if any item failed; otherwise pending background if any is still running.
		const backgroundSlot = TOOL_CARD_BG_SLOT[overall];
		const itemPaints = items.map((item) => item.expandedRows(Math.max(1, width - 2), theme));
		const expandedHit = this.expandedPaintCache;
		if (
			expandedHit &&
			expandedHit.width === width &&
			expandedHit.hover === this.hintHovered &&
			expandedHit.theme === this.patch.theme &&
			expandedHit.fullscreen === isToolTuiFullscreen() &&
			expandedHit.bgSlot === backgroundSlot &&
			expandedHit.paints.length === itemPaints.length &&
			expandedHit.paints.every((paint, index) => paint === itemPaints[index])
		) {
			return expandedHit.lines;
		}
		for (let index = 0; index < total; index++) {
			const item = items[index];
			const color = item.status === "pending" ? "dim" : item.status;
			const last = index === total - 1;
			const branch = last ? "└" : "├";
			const continuation = last ? "  " : "│ ";
			const rows = panelRows(itemPaints[index], last);
			const imageRows = imageBlockRows(rows);
			for (let lineIndex = 0; lineIndex < rows.length; lineIndex++) {
				const prefix =
					lineIndex === 0
						? `${fg("dim", branch)} ${fg(color, statusIcon(item.status))} `
						: fg("dim", continuation);
				const imageKind = imageRows.get(lineIndex);
				if (imageKind) {
					lines.push(
						imageBackgroundRow(
							theme,
							backgroundSlot,
							prefix + (imageKind === "anchor" ? rows[lineIndex] : ""),
							imageKind,
							width,
						),
					);
					continue;
				}
				lines.push(paddedBackgroundRow(theme, backgroundSlot, prefix + rows[lineIndex], width));
			}
		}
		lines.push(paddedBackgroundRow(theme, backgroundSlot, "", width));
		this.expandedPaintCache = {
			width,
			hover: this.hintHovered,
			theme: this.patch.theme,
			fullscreen: isToolTuiFullscreen(),
			bgSlot: backgroundSlot,
			paints: itemPaints,
			lines,
		};
		return lines;
	}
}

function ungroup(patch: Patch): void {
	for (const group of [...patch.groups]) {
		const parent = (group as any)[PARENT_KEY];
		const children = parent?.children;
		if (!Array.isArray(children)) {
			patch.groups.delete(group);
			continue;
		}
		const index = children.indexOf(group);
		if (index < 0) {
			patch.groups.delete(group);
			continue;
		}
		const tools = group.releaseTools();
		for (const tool of tools) tool[PARENT_KEY] = parent;
		children.splice(index, 1, ...tools);
	}
}

/** Keep a group whenever it has at least two display items (a single notification can also contain multiple agents). */
function normalizeGroup(_patch: Patch, group: ToolGroupComponent): void {
	if (groupItems(group.children).length > 1) return;
	const parent = (group as any)[PARENT_KEY];
	const index = parent?.children?.indexOf(group) ?? -1;
	const tools = group.releaseTools();
	delete (group as any)[PARENT_KEY];
	if (index < 0) {
		for (const tool of tools) delete tool[PARENT_KEY];
		return;
	}
	for (const tool of tools) tool[PARENT_KEY] = parent;
	parent.children.splice(index, 1, ...tools);
}

function maybeGroup(patch: Patch, parent: any, component: any): void {
	if (
		!patch.active ||
		!patch.enabled() ||
		parent instanceof ToolGroupComponent ||
		!isGroupable(component)
	)
		return;
	component[GENERATION_KEY] = patch.generation;
	const children = parent?.children;
	if (!Array.isArray(children)) return;
	const index = children.indexOf(component);
	const prior = previousSibling(children, index - 1);
	if (prior?.child instanceof ToolGroupComponent && (prior.child as any).patch === patch) {
		children.splice(index, 1);
		prior.child.addTool(component);
		return;
	}
	const members = [component];
	let firstIndex = index;
	if (prior && isGroupable(prior.child) && prior.child[GENERATION_KEY] === patch.generation) {
		members.unshift(prior.child);
		firstIndex = prior.index;
	}
	// Decide by display items rather than component count: a single batch notification also forms a group while keeping the original message intact inside.
	if (groupItems(members).length < 2) return;
	const group = new ToolGroupComponent(patch);
	for (const member of members) group.addTool(member);
	(group as any)[PARENT_KEY] = parent;
	// Remove the second component when merging two adjacent ones; any spacer between them remains after the group.
	if (firstIndex !== index) children.splice(index, 1);
	children[firstIndex] = group;
}

/** `/reload` does not re-run `addChild`; scan currently mounted roots and re-apply the same grouping rules to existing tools. */
function regroup(patch: Patch, root: any): void {
	if (!patch.active || !patch.enabled() || !root) return;
	walkComponentTree(root, (value: any) => {
		// Group cards and groupable tools are grouping boundaries: stop descending (matching existing traversal filter).
		if (value instanceof ToolGroupComponent || isGroupable(value)) return false;
		const children = value.children;
		if (Array.isArray(children)) {
			for (const child of [...children]) {
				if (child && typeof child === "object") child[PARENT_KEY] = value;
				maybeGroup(patch, value, child);
			}
		}
	});
}

export type ToolGroupingHooks = {
	setTheme(theme: any): void;
	refresh(root?: any): void;
	shutdown(): void;
};

export function installToolGrouping(getEnabled: () => boolean): ToolGroupingHooks {
	const prototype = getContainerPrototype();
	if (!prototype) {
		return { setTheme() {}, refresh() {}, shutdown() {} };
	}
	const previous = patchRegistry.get<Patch>(PATCH_KEY);
	if (previous) {
		previous.active = false;
		previous.enabled = () => false;
		if (previous.animationTimer) clearTimeout(previous.animationTimer);
		previous.animationTimer = null;
		ungroup(previous);
	}
	const original = {
		addChild:
			previous && prototype.addChild === previous.installed.addChild
				? previous.original.addChild
				: prototype.addChild,
		removeChild:
			previous && prototype.removeChild === previous.installed.removeChild
				? previous.original.removeChild
				: prototype.removeChild,
		clear:
			previous && prototype.clear === previous.installed.clear
				? previous.original.clear
				: prototype.clear,
	};
	const patch: Patch = {
		owner: {},
		active: true,
		prototype,
		original,
		installed: undefined as any,
		groups: new Set(),
		enabled: getEnabled,
		generation: 0,
		lastEnabled: getEnabled(),
		animationTimer: null,
	};
	patch.installed = {
		addChild: function (this: any, component: any) {
			const result = patch.original.addChild.call(this, component);
			if (component && typeof component === "object") component[PARENT_KEY] = this;
			maybeGroup(patch, this, component);
			return result;
		},
		removeChild: function (this: any, component: any) {
			const group = component?.[PARENT_KEY];
			if (group instanceof ToolGroupComponent && (group as any)[PARENT_KEY] === this) {
				group.removeTool(component);
				normalizeGroup(patch, group);
				return;
			}
			const result = patch.original.removeChild.call(this, component);
			if (component?.[PARENT_KEY] === this) delete component[PARENT_KEY];
			if (this instanceof ToolGroupComponent) normalizeGroup(patch, this);
			if (component instanceof ToolGroupComponent) {
				for (const tool of component.releaseTools()) delete tool[PARENT_KEY];
			}
			return result;
		},
		clear: function (this: any) {
			for (const child of [...(this.children ?? [])]) {
				if (child instanceof ToolGroupComponent) {
					for (const tool of child.releaseTools()) delete tool[PARENT_KEY];
				}
				if (child?.[PARENT_KEY] === this) delete child[PARENT_KEY];
			}
			if (this instanceof ToolGroupComponent) patch.groups.delete(this);
			return patch.original.clear.call(this);
		},
	};
	prototype.addChild = patch.installed.addChild;
	prototype.removeChild = patch.installed.removeChild;
	prototype.clear = patch.installed.clear;
	patchRegistry.install(PATCH_KEY, patch);
	return {
		setTheme(theme: any) {
			patch.theme = theme;
		},
		refresh(root?: any) {
			const enabled = patch.enabled();
			if (enabled !== patch.lastEnabled) {
				patch.lastEnabled = enabled;
				if (enabled) patch.generation++;
			}
			if (enabled) regroup(patch, root);
			else ungroup(patch);
		},
		shutdown() {
			if (!patch.active) return;
			patch.active = false;
			if (patch.animationTimer) clearTimeout(patch.animationTimer);
			patch.animationTimer = null;
			patch.enabled = () => false;
			ungroup(patch);
			if (prototype.addChild === patch.installed.addChild)
				prototype.addChild = patch.original.addChild;
			if (prototype.removeChild === patch.installed.removeChild)
				prototype.removeChild = patch.original.removeChild;
			if (prototype.clear === patch.installed.clear) prototype.clear = patch.original.clear;
		},
	};
}
