/**
 * ccstyle tool card core: call/result rendering without touching prototype patches.
 * Default mode uses this to wrap ToolExecutionComponent; compact's expanded panel reuses the same render.
 */
import { Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { type CompactStyleMode, config, getToolDisplayConfig } from "../../config/config.ts";
import { fitSegmentsByPriority } from "../../utils/fit-segments.ts";
import { oneLine } from "../../utils/format.ts";
import { isToolCallHovered } from "../mouse/hover.ts";
import { expandedLineLimit } from "../transcript/scope.ts";
import {
	isAskUserTool,
	askUserExpandedBody,
	askUserQuestionCount,
	createAskUserResultComponent,
} from "./ask-user-question.ts";
import { BASH_LIVE_PREVIEW_LINES, bashLivePreview } from "./bash-preview.ts";
import {
	CODEMODE_TOOL_NAME,
	codemodeExpandedBody,
	createCodemodeResultComponent,
} from "./codemode.ts";
import {
	buildStreamingWritePreview,
	countWriteDiffStats,
	STREAMING_WRITE_PREVIEW_LINES,
	STREAMING_WRITE_PREVIEW_LINES_EXPANDED,
	writeStatsInCollapsedBody,
} from "./diff/diff-renderer.ts";
import { renderRichToolResult, type WriteExecutionMetadataStore } from "./diff/index.ts";
import { renderPendingDiffPreview } from "./diff/pending-preview.ts";
import { mcpToolTitle } from "./mcp-title.ts";
import {
	fitToolCallSummary,
	humanizeToolLabel,
	isLikelyQuietCommand,
	renderToolSummary,
	SHELL_TOOL_NAMES,
	showMoreHintText,
	toolCallSummary,
} from "./names.ts";
import {
	classifyToolFailure,
	collapsedResultSummary,
	expandedBodyComponent,
	failureSummaryText,
	formatToolDuration,
	insetComponent,
	outputTotalLines,
	renderCollapsedToolResult,
	renderCollapsedToolResultToWidth,
	tailTextFromResult,
	textFromResult,
	toolViewportWidth,
} from "./result.ts";
import {
	agentStatusLabel,
	isFailedSubagentStatus,
	measuredStats,
} from "./subagent-notification.ts";
import { hasExpandableDetail, isExpandedToolIoView, renderExpandedToolResult } from "./tool-io.ts";
import {
	isLiveToolCall,
	isToolExpanded,
	pendingIcon,
	resolveToolVisualState,
	scheduleAnimation,
	setToolVisualState,
	settledIcon,
	toolIconColor,
} from "./tool-state.ts";

/** Live tail preview body for bash (takes trailing output window while running; caller guarantees `total > 0`). */
function bashLivePreviewBody(
	preview: { header: string | null; tail: string[] },
	theme: any,
	expanded: boolean,
): unknown {
	const rows = [
		...(preview.header ? [`⎿ ${preview.header}`] : []),
		...preview.tail.map((line, index) =>
			index === 0 && preview.header == null ? `⎿ ${line}` : `    ${line}`,
		),
	];
	const body = {
		render(innerWidth: number): string[] {
			const width = Math.max(1, innerWidth);
			return rows.map((line) => truncateToWidth(theme.fg("muted", line), width, ""));
		},
		invalidate() {},
	};
	return expanded ? body : insetComponent(body);
}


/** `(+A -D)`: `text` for width measurement, `styled` for rendering. Shared by default write title and compact edit/write titles. */
export function styleChangeCounts(
	fg: (color: string, text: string) => string,
	added: number,
	removed: number,
): { text: string; styled: string } {
	return {
		text: ` (+${added} -${removed})`,
		styled: ` ${fg("dim", "(")}${fg("success", `+${added}`)} ${fg("error", `-${removed}`)}${fg("dim", ")")}`,
	};
}

/** Both rich diff entrypoints (here and compact's `paintCompactEditWrite`) rely on `renderRichToolResult`
 * returning undefined to yield, so only check mode and tool name here to avoid a conflicting gate. */
export function shouldRenderRichDiff(
	mode: CompactStyleMode,
	toolName: string,
	isError: boolean,
): boolean {
	return mode === "on" && !isError && (toolName === "edit" || toolName === "write");
}

function renderDefault(tool: any, slot: "renderCall" | "renderResult", args: any[], fallback = "") {
	try {
		if (typeof tool?.[slot] === "function") return tool[slot](...args);
	} catch {
		// Fall through to raw fallback.
	}
	return new Text(fallback, 0, 0);
}

export const AGENT_TOOL_NAME = "Agent";

type ParsedTask = { id: string; status: string; subject: string };

function parseTaskList(text: string): ParsedTask[] {
	return text
		.split("\n")
		.map((line) => line.match(/^#(\d+) \[([^\]]+)] (.+)$/))
		.filter((match): match is RegExpMatchArray => Boolean(match))
		.map((match) => ({ id: match[1]!, status: match[2]!, subject: match[3]! }));
}

function taskListSummary(tasks: ParsedTask[]): string {
	const counts = { pending: 0, in_progress: 0, completed: 0 };
	for (const task of tasks) {
		if (task.status in counts) counts[task.status as keyof typeof counts]++;
	}
	return [
		`${tasks.length} tasks`,
		counts.in_progress ? `${counts.in_progress} in progress` : "",
		counts.pending ? `${counts.pending} pending` : "",
		counts.completed ? `${counts.completed} completed` : "",
	]
		.filter(Boolean)
		.join(" · ");
}

function renderExpandedTaskResult(
	toolName: string,
	text: string,
	theme: any,
	isError: boolean,
): any | undefined {
	if (isError) return undefined;
	if (toolName === "TaskList") {
		const tasks = parseTaskList(text);
		if (!tasks.length) return undefined;
		const limit = Math.max(1, expandedLineLimit(config.expandedPreviewMaxLines));
		const rows = tasks.slice(0, limit).map((task) => {
			const color =
				task.status === "completed"
					? "success"
					: task.status === "in_progress"
						? "warning"
						: "muted";
			return `${theme.fg("accent", `#${task.id}`)} ${theme.fg(color, task.status)} ${theme.fg("dim", task.subject)}`;
		});
		if (tasks.length > rows.length)
			rows.push(theme.fg("muted", `… ${tasks.length - rows.length} more tasks`));
		// Flush-left: outer expanded card Box(1,1) supplies 1-cell padding
		return new Text(
			`⎿ ${theme.fg("muted", taskListSummary(tasks))}\n${rows.map((r) => `  ${r}`).join("\n")}`,
			0,
			0,
		);
	}
	const line = text.trim();
	if (!line || line.includes("\n")) return undefined;
	let formatted: string | undefined;
	const taskCreateMatch =
		toolName === "TaskCreate" ? line.match(/^Task #(\d+) created successfully: (.+)$/) : null;
	const taskUpdateMatch =
		toolName === "TaskUpdate" ? line.match(/^Updated task #(\d+) (.+)$/) : null;
	if (taskCreateMatch) {
		const match = taskCreateMatch;
		formatted = `${theme.fg("success", "Created task")} ${theme.fg("accent", `#${match[1]}`)} ${theme.fg("muted", match[2])}`;
	} else if (taskUpdateMatch) {
		const match = taskUpdateMatch;
		formatted = `${theme.fg("success", "Updated task")} ${theme.fg("accent", `#${match[1]}`)} ${theme.fg("muted", match[2])}`;
	} else if (toolName === "TaskExecute") {
		formatted = `${theme.fg("success", "Started")} ${theme.fg("muted", line)}`;
	} else if (toolName === "TaskStop") {
		formatted = `${theme.fg("success", "Stopped")} ${theme.fg("muted", line)}`;
	}
	return formatted ? new Text(`⎿ ${formatted}`, 0, 0) : undefined;
}

/**
 * Tool elapsed duration (ms). Once settled, prefer Pi's recorded `durationMs` (monotonic,
 * also available on restored rows); while running, Pi leaves it undefined in render context
 * so fall back to the clock started in `renderCall`. Returns undefined if unavailable; clamped at 0.
 */
function toolElapsedMs(context: any, isPartial: boolean): number | undefined {
	const recorded = context?.durationMs;
	if (!isPartial && typeof recorded === "number" && Number.isFinite(recorded) && recorded >= 0) {
		return recorded;
	}
	const startedAt = context?.state?.ccstyleShellStartedAt;
	if (typeof startedAt !== "number") return undefined;
	const endedAt = context?.state?.ccstyleShellEndedAt;
	const end = typeof endedAt === "number" ? endedAt : Date.now();
	return Math.max(0, end - startedAt);
}

/**
 * Shell duration text. Pi's native shell renderer prints a line at the bottom of results,
 * which ccstyle's generic collapsed row replaces.
 *
 * Try both paths: prefer `durationMs` on newer Pi (monotonic, survives restore); fall back
 * to our own clock (started in `renderCall`, latched once on settle; also drives live running timer).
 */
function shellDurationText(toolName: string, context: any, isPartial: boolean): string {
	if (!SHELL_TOOL_NAMES.has(toolName)) return "";
	const elapsed = toolElapsedMs(context, isPartial);
	return elapsed === undefined ? "" : formatToolDuration(elapsed);
}

/** Slow non-shell read/search tools: show duration only at >=1s so fast calls stay clean (matching group rows). */
const SLOW_RESULT_TOOL_NAMES = new Set(["read", "grep", "find", "ls"]);

function slowResultDurationText(toolName: string, context: any): string {
	if (!SLOW_RESULT_TOOL_NAMES.has(toolName.toLowerCase())) return "";
	const elapsed = toolElapsedMs(context, false);
	return elapsed !== undefined && elapsed >= 1_000 ? formatToolDuration(elapsed) : "";
}

/**
 * Running expanded view: same Input / Output layout as settled.
 * Show `Pending…` before output arrives (empty text would render as `Done`).
 * Whitespace-only counts as empty; non-empty output preserves indentation without full trim.
 * Shell elapsed time attaches to the footer via a getter so seconds update with animation ticks.
 */
function renderRunningExpandedResult(toolName: string, result: any, context: any, theme: any): any {
	// Shell output scrolls: Pi keeps the tail, so slice the tail too to show latest progress.
	const text = SHELL_TOOL_NAMES.has(toolName)
		? tailTextFromResult(result, 32_768)
		: textFromResult(result);
	const view = renderExpandedToolResult(
		text.trim() ? text : "Pending…",
		theme,
		false,
		context?.lastComponent,
		context?.args,
		context,
		true,
	);
	if (isExpandedToolIoView(view) && SHELL_TOOL_NAMES.has(toolName)) {
		view.setFooter(() => shellDurationText(toolName, context, true) || undefined);
	}
	return view;
}

/**
 * Running collapsed row: `   ⎿ Pending… · 12.4s · click to show more`.
 * Hint must stay at the end of the line: `collapsedHintHitbox` matches the tail, and without it
 * the row cannot be clicked or recognized as expandable. Read elapsed inside `render()` so ticks update it.
 */
function renderRunningCollapsedResult(options: {
	toolName: string;
	context: any;
	theme: any;
	/** Result tree for `ask_user_question` uses 1-space indent to align with its ├/└. */
	prefix?: string;
}): any {
	const { toolName, context, theme, prefix } = options;
	const toolCallId = context?.toolCallId;
	const hintPrefix = theme.fg("dim", " · ");
	const hint = hintPrefix + theme.fg("dim", showMoreHintText());
	const hoveredHint = hintPrefix + theme.fg("text", showMoreHintText());
	let cachedWidth: number | undefined;
	let cachedBody: string | undefined;
	let cachedLine: string | undefined;
	let cachedHoveredLine: string | undefined;
	return {
		render(width: number) {
			const elapsed = shellDurationText(toolName, context, true);
			const body = elapsed ? `Pending… · ${elapsed}` : "Pending…";
			if (cachedLine === undefined || cachedWidth !== width || cachedBody !== body) {
				cachedWidth = width;
				cachedBody = body;
				cachedLine = theme.fg("muted", renderCollapsedToolResultToWidth(body, hint, width, prefix));
				cachedHoveredLine = theme.fg(
					"muted",
					renderCollapsedToolResultToWidth(body, hoveredHint, width, prefix),
				);
			}
			return [isToolCallHovered(toolCallId) ? cachedHoveredLine! : cachedLine];
		},
		invalidate(): void {},
	};
}

/**
 * Agent `renderResult`: mirrors pi-subagents branches while normalizing to ccstyle `⎿` rows.
 * Delegates `running`/`partial` to the original renderer (only it has spinner frames and activity text);
 * renders `background`/`completed`/`stopped`/`error` as single-line summaries, or uses the generic expanded view.
 */
function renderAgentResult(
	originalTool: any,
	result: any,
	options: any,
	theme: any,
	context: any,
	expanded: boolean,
	isError: boolean,
): any | undefined {
	const details = result?.details;
	const text = textFromResult(result);
	// Without subagent status (fallback path for pi-subagents), defer to generic rendering.
	if (!details?.status) return undefined;

	const isPartial = Boolean(options?.isPartial);
	const status = String(details.status);

	// running: delegate verbatim so pi-subagents' spinner/activity component animates live.
	if (isPartial || status === "running") {
		return renderDefault(originalTool, "renderResult", [result, options, theme, context], text);
	}

	const stats = measuredStats(details).join(" · ");

	const agentId = details.agentId ? `ID: ${details.agentId}` : "";
	const tail = (body: string) => (stats ? `${body} · ${stats}` : body);

	if (status === "background") {
		if (!expanded) {
			const body = tail(`Running in background${agentId ? ` · ${agentId}` : ""}`);
			return new Text(theme.fg("muted", renderCollapsedToolResult(body, "")), 0, 0);
		}
		const view = renderExpandedToolResult(
			`Running in background${agentId ? ` · ${agentId}` : ""}`,
			theme,
			false,
			context?.lastComponent,
			context?.args,
			context,
			true,
		);
		return view;
	}

	if (status === "completed" || status === "steered") {
		if (!expanded) {
			const label = status === "steered" ? "Wrapped up (turn limit)" : "Done";
			const body = [label, stats].filter(Boolean).join(" · ");
			return new Text(theme.fg("muted", renderCollapsedToolResult(body, "")), 0, 0);
		}
		const view = renderExpandedToolResult(
			text || "Done",
			theme,
			Boolean(isError),
			context?.lastComponent,
			context?.args,
			context,
			true,
		);
		return view;
	}

	if (status === "stopped") {
		const body = tail("Stopped");
		return new Text(theme.fg("muted", renderCollapsedToolResult(body, "")), 0, 0);
	}

	// error / aborted: first error line + stats, consistent with generic failure rows.
	const label = agentStatusLabel(status);
	const firstLine = text.split("\n").find((line) => line.trim()) ?? label;
	const body = tail(oneLine(firstLine, 72));
	return new Text(
		theme.fg(
			isFailedSubagentStatus(status) ? "error" : "muted",
			renderCollapsedToolResult(body, ""),
		),
		0,
		0,
	);
}

/** Wrap any tool definition with ccstyle call/result rendering. */
export function createCcstyleTool(
	originalTool: any,
	writeExecutionMetadata: WriteExecutionMetadataStore,
	toolName: string,
): any {
	const label = originalTool.label || toolName;
	const defaultTitle = label === toolName ? humanizeToolLabel(label) : label;
	// MCP tools use the real tool name exposed by the adapter without humanization
	const title = mcpToolTitle({ toolName, definition: originalTool }) ?? defaultTitle;

	return {
		...originalTool,
		renderShell: "self",
		renderCall(args: any, theme: any, context: any) {
			if (config.mode === "off") {
				return renderDefault(originalTool, "renderCall", [args, theme, context], String(toolName));
			}

			// Shell timing starts when execution begins; restored rows lack `executionStarted` and are excluded.
			if (
				SHELL_TOOL_NAMES.has(toolName) &&
				context?.executionStarted &&
				context.state &&
				context.state.ccstyleShellStartedAt === undefined
			) {
				context.state.ccstyleShellStartedAt = Date.now();
			}

			const visualState = resolveToolVisualState(context);
			const isPending =
				visualState === "pending" ||
				(!visualState && (context?.isPartial || context?.executionStarted));
			// Animate during the waiting window (streaming args or awaiting dispatch): Pi waits until the
			// assistant message finishes before dispatching execution, so checking `executionStarted` alone would freeze frame 1.
			const animating =
				isPending && (Boolean(context?.executionStarted) || isLiveToolCall(context?.toolCallId));
			if (animating) scheduleAnimation(context, { light: true });
			const settledRawIcon = isPending ? "" : settledIcon(toolName, visualState);
			const settledIconStyled = theme.fg(
				visualState === "success" ? "success" : toolIconColor(context),
				settledRawIcon,
			);
			// Per-frame spinner: fetch frame inside render() so the timer only needs requestRender
			// instead of rebuilding the whole card via updateDisplay on every tick.
			const pendingIconStyled = () => theme.fg(toolIconColor(context), pendingIcon(toolName));
			const summary = toolCallSummary(toolName, args, {
				title,
				variant: "default",
				cwd: context?.cwd,
			});
			// ask_user_question: question text is listed per row in the collapsed result tree, so keep only
			// tool name and question count in the title instead of repeating the first question.
			if (isAskUserTool(toolName)) {
				// Pi's render context omits `result`; read question count from here.
				const questionCount = askUserQuestionCount(context?.result, args);
				summary.main = title;
				summary.detail = questionCount === undefined ? "" : ` (+${questionCount})`;
				summary.payload = undefined;
			}
			let writeStatsText = "";
			let writeStatsStyled = "";
			// At 0 collapsed preview lines, counts are shown on the body line (`⎿ diff +A -D · created …`); do not duplicate in title.
			const statsInBody = writeStatsInCollapsedBody(
				Boolean(context?.expanded),
				getToolDisplayConfig(),
			);
			if (toolName === "write" && visualState === "success" && !statsInBody) {
				const meta = writeExecutionMetadata.get(context?.toolCallId);
				const stats = countWriteDiffStats(
					typeof args?.content === "string" ? args.content : undefined,
					meta?.previousContent,
					meta?.fileExistedBeforeWrite,
				);
				if (stats) {
					const counts = styleChangeCounts(
						(color, text) => theme.fg(color, text),
						stats.added,
						stats.removed,
					);
					writeStatsText = counts.text;
					writeStatsStyled = counts.styled;
				}
			}
			const extraText = writeStatsText || summary.detail;
			const extraStyled = writeStatsStyled || theme.fg("dim", summary.detail);
			// bash live line count: append output line count to title while running, hide once settled (bash only).
			// Read state live inside render() so the count grows with output rather than freezing in a closure.
			const liveCountOf = (): { text: string; styled: string } => {
				const liveState = (context?.state ?? {}) as { _liveLineCount?: unknown };
				const showLive =
					config.liveToolPreview !== false &&
					toolName === "bash" &&
					isPending &&
					Boolean(context?.executionStarted) &&
					typeof liveState._liveLineCount === "number" &&
					liveState._liveLineCount > 0;
				return showLive
					? {
							text: ` · ${liveState._liveLineCount} lines`,
							styled: theme.fg("dim", ` · ${liveState._liveLineCount} lines`),
						}
					: { text: "", styled: "" };
			};
			let cachedWidth: number | undefined;
			let cachedRows: string[] | undefined;
			let cachedIcon: string | undefined;
			let cachedLive: string | undefined;
			const expanded = Boolean(context?.expanded);
			return {
				render(width: number) {
					// Light ticks only call requestRender; renew here so the animation sustains itself.
					if (animating) scheduleAnimation(context, { light: true });
					// Queued before starting: static dim dot without spinning (braille only spins when running).
					const icon = isPending
						? animating
							? pendingIconStyled()
							: theme.fg("dim", "●")
						: settledIconStyled;
					const liveCount = liveCountOf();
					// Streaming write lines grow with args: include content length in cache key to recompute on change.
					const streamKey =
						toolName === "write" && isPending && typeof args?.content === "string"
							? args.content.length
							: -1;
					if (
						cachedRows !== undefined &&
						cachedWidth === width &&
						cachedIcon === icon &&
						cachedLive === `${liveCount.text}\0${streamKey}`
					) {
						return cachedRows;
					}
					const viewportWidth = toolViewportWidth(width);
					// Expanded cards render flush-left (outer Box pads 1); collapsed self-shell keeps 1 leading space
					const lead = expanded ? "" : " ";
					const callWidth = Math.max(
						0,
						viewportWidth - visibleWidth(icon) - 1 - (expanded ? 0 : 1),
					);
					cachedWidth = width;
					cachedIcon = icon;
					// 2-segment priority fitting (`fitSegmentsByPriority`): main text takes priority;
					// detail (including live suffix) yields first, then main truncates by existing rules.
					// Identical to previous behavior when wide enough.
					const fullExtraText = extraText + liveCount.text;
					const fullExtraStyled = extraStyled + liveCount.styled;
					// Path-based summaries have only a prefix in `main`; measure rendered path width
					// so `detail` does not falsely appear to fit and get hard-clipped mid-token like `(offset=…`.
					const mainText = fitToolCallSummary(summary, Number.MAX_SAFE_INTEGER);
					const fitted = fitSegmentsByPriority(
						[
							{
								text: mainText,
								priority: 2,
								truncate: (text, budget) => fitToolCallSummary({ ...summary, main: text }, budget),
							},
							{
								text: fullExtraText,
								priority: 1,
								compactText: "",
								truncate: (text, budget) => (visibleWidth(text) <= budget ? text : ""),
							},
						],
						callWidth,
						"…",
						0,
					);
					// Middle-truncate paths to available width so full-line truncation won't hide the filename.
					// Pass fitted main through `renderToolSummary` to append payload (gateway MCP JSON args).
					const bodyLine = `${lead}${icon} ${renderToolSummary({ ...summary, main: fitted[0] ?? "" }, callWidth, theme.fg.bind(theme))}${fitted[1] ? fullExtraStyled : ""}`;
					const titleLine = truncateToWidth(bodyLine, viewportWidth, "");
					// Streaming write args lines: `renderResult` only runs once `result` exists and cannot
					// reach the arg-streaming phase (which can last tens of seconds); `renderCall` follows `updateArgs` on every chunk.
					if (
						toolName === "write" &&
						isPending &&
						context?.argsComplete !== true &&
						typeof args?.content === "string"
					) {
						const streamLead = expanded ? "⎿ " : "   ⎿ ";
						const preview = buildStreamingWritePreview(
							args.content,
							width,
							theme,
							"",
							streamLead,
							expanded ? STREAMING_WRITE_PREVIEW_LINES_EXPANDED : STREAMING_WRITE_PREVIEW_LINES,
						);
						if (preview) {
							const streamRows = expanded
								? [preview.head, ...preview.rows]
								: [preview.head, ...preview.rows.map((row) => ` ${row}`)];
							cachedLive = `${liveCount.text}\0${streamKey}`;
							cachedRows = [titleLine, ...streamRows];
							return cachedRows;
						}
					}
					cachedLive = `${liveCount.text}\0${streamKey}`;
					cachedRows = [titleLine];
					return cachedRows;
				},
				invalidate() {
					cachedRows = undefined;
					cachedIcon = undefined;
				},
			};
		},
		renderResult(result: any, options: any, theme: any, context: any) {
			if (config.mode === "off") {
				return renderDefault(
					originalTool,
					"renderResult",
					[result, options, theme, context],
					textFromResult(result),
				);
			}

			const expanded = isToolExpanded(options, context);
			const isError = Boolean(options?.isError || context?.isError);
			// Agent: delegate `running` to original renderer (only it has spinner/activity); render others as `⎿` summary rows.
			// Match toolName case-insensitively so upstream casing changes don't break silently.
			if (toolName.toLowerCase() === AGENT_TOOL_NAME.toLowerCase()) {
				const agentResult = renderAgentResult(
					originalTool,
					result,
					options,
					theme,
					context,
					expanded,
					isError,
				);
				if (agentResult) return agentResult;
			}
			// codemode: collapsed view renders nested call tree; expanded view renders all calls + output without script header
			if (toolName === CODEMODE_TOOL_NAME) {
				if (!options?.isPartial) setToolVisualState(context, isError ? "error" : "success");
				if (expanded) {
					return renderExpandedToolResult(
						codemodeExpandedBody(result),
						theme,
						isError,
						context?.lastComponent,
						context?.args,
						context,
						true,
					);
				}
				// Stop reusing expanded view when collapsed so hover/mouse hit-testing won't target a hidden component
				if (context?.state) context.state.ccstyleIoView = undefined;
				const toolCallId = context?.toolCallId;
				return createCodemodeResultComponent({
					result,
					theme,
					running: Boolean(options?.isPartial),
					isError,
					isHovered: () => isToolCallHovered(toolCallId),
					code: context?.args?.code,
				});
			}
			// ask_user_question: collapsed view formats Q&A tree; expanded view lists selections per question.
			if (isAskUserTool(toolName)) {
				if (!options?.isPartial) setToolVisualState(context, isError ? "error" : "success");
				if (options?.isPartial) {
					// Allow expanding while waiting for answers to inspect questions (`args.questions`); 1-space indent when collapsed.
					if (expanded) return renderRunningExpandedResult(toolName, result, context, theme);
					// Clear expanded view on collapse, matching generic partial collapse.
					if (context?.state) context.state.ccstyleIoView = undefined;
					return renderRunningCollapsedResult({ toolName, context, theme, prefix: " ⎿ " });
				}
				if (expanded) {
					return renderExpandedToolResult(
						askUserExpandedBody(result),
						theme,
						isError,
						context?.lastComponent,
						context?.args,
						context,
						true,
					);
				}
				if (context?.state) context.state.ccstyleIoView = undefined;
				const toolCallId = context?.toolCallId;
				return createAskUserResultComponent({
					result,
					theme,
					isError,
					isHovered: () => isToolCallHovered(toolCallId),
				});
			}
			if (options?.isPartial) {
				// Keep 3-space indent when collapsed to align with settled `   ⎿ …` so the row doesn't shift horizontally on completion.
				const state = context != null ? (context.state ?? {}) : {};
				if (context != null) context.state = state;
				if (typeof state.ccstylePendingSince !== "number") state.ccstylePendingSince = Date.now();
				const elapsedSec = Math.max(0, Math.floor((Date.now() - state.ccstylePendingSince) / 1000));
				const timing = elapsedSec > 0 ? ` · ${elapsedSec}s` : "";
				const lead = expanded ? "⎿" : "   ⎿";
				// Streaming `write` args already show a head preview via `renderCall` (`updateArgs` always runs);
				// return an empty row on the result side to avoid duplicating or adding a second spinner.
				if (
					toolName === "write" &&
					typeof context?.args?.content === "string" &&
					context?.argsComplete !== true
				) {
					return new Text("", 0, 0);
				}
				// Show in-memory projected diff preview once edit/write args are complete without waiting for disk write;
				// fall back to Pending row if projection fails (missing args / over limit / mismatch). Keep preview in expanded view too.
				if (
					(toolName === "edit" || toolName === "write") &&
					context?.argsComplete === true &&
					!options?.isError &&
					!context?.isError
				) {
					const previewToolCallId = context?.toolCallId;
					const preview = renderPendingDiffPreview(toolName, context, {
						expanded,
						isHovered: () => isToolCallHovered(previewToolCallId),
						invalidate: () => context?.invalidate?.(),
						displayConfig: getToolDisplayConfig,
						theme,
					});
					if (preview) {
						// Single-spinner rule: no spinner in preview header (title spinner suffices); keep timing.
						const previewHead = theme.fg("muted", `${lead} Preview…${timing}`);
						const body = {
							render(innerWidth: number): string[] {
								return [previewHead, ...preview.render(innerWidth)];
							},
							invalidate() {
								preview.invalidate?.();
							},
						};
						return expanded ? body : insetComponent(body);
					}
				}
				// Running expanded uses the same Input / Output layout as settled: full command and partial output.
				if (expanded) return renderRunningExpandedResult(toolName, result, context, theme);
				// Live tail preview for bash: slice trailing output window while running; fall back to Pending on empty output.
				if (SHELL_TOOL_NAMES.has(toolName) && config.liveToolPreview !== false) {
					const liveLimit = Math.max(1, config.liveToolPreviewLines || BASH_LIVE_PREVIEW_LINES);
					// Slice from the tail, not head: Pi retains only the last 2000 lines / 50KB, so slicing
					// from the head freezes live previews once output exceeds 16KB.
					const live = bashLivePreview(tailTextFromResult(result), liveLimit);
					if (live.total > 0) {
						// Truncated `total` only reflects the window; prefer Pi's true total when available.
						const total = Math.max(live.total, outputTotalLines(result) ?? 0);
						const preview =
							total === live.total
								? live
								: {
										total,
										header: `… (${total - live.tail.length} earlier lines)`,
										tail: live.tail,
									};
						const liveState = context?.state ?? {};
						liveState._liveLineCount = preview.total;
						if (context != null) context.state = liveState;
						return bashLivePreviewBody(preview, theme, false);
					}
				}
				// Collapsed row retains trailing show-more hint and elapsed time (hint is mouse hit-testing anchor).
				return renderRunningCollapsedResult({ toolName, context, theme });
			}

			// Shell: latch end time once when result settles so this row stays stable afterward.
			if (
				SHELL_TOOL_NAMES.has(toolName) &&
				context?.state &&
				context.state.ccstyleShellEndedAt === undefined
			) {
				context.state.ccstyleShellEndedAt = Date.now();
			}
			// Collapsed attaches duration after summary; expanded attaches it after Output body (matching native footer).
			const duration =
				shellDurationText(toolName, context, false) || slowResultDurationText(toolName, context);

			setToolVisualState(context, isError ? "error" : "success");
			const toolCallId = context?.toolCallId;
			if (shouldRenderRichDiff(config.mode, toolName, Boolean(isError))) {
				// Getter ensures Diff indicator / wrap / limits update on next draw
				const richResult = renderRichToolResult(
					toolName,
					result,
					{
						...options,
						expanded,
						// Global shared state prevents stale closures after `/reload`
						isHovered: () => isToolCallHovered(toolCallId),
					},
					theme,
					context,
					writeExecutionMetadata,
					getToolDisplayConfig,
				);
				// Expanded view gets padding from outer Box(1,1) and indents first line by 2 cols to align with title text; collapsed uses insetComponent
				if (richResult)
					return expanded ? expandedBodyComponent(richResult) : insetComponent(richResult);
			}

			// Shell content is tail-truncated by Pi (last 2000 lines / 50KB); head-truncating at 16KB
			// would cut off the final output/error. Give expanded view a higher cap so show-more reaches the full retained window.
			const text = SHELL_TOOL_NAMES.has(toolName)
				? tailTextFromResult(result, expanded ? 49_152 : 16_384)
				: textFromResult(result, expanded);
			const args = context?.args;
			// Split failures: user-initiated cancel/reject becomes dim short phrase; only real errors use red.
			const failureKind = isError ? classifyToolFailure(text) : null;
			const halted =
				failureKind === "cancelled" || failureKind === "interrupted" || failureKind === "rejected";
			const failColor = halted ? "dim" : "error";
			if (expanded) {
				const taskResult = renderExpandedTaskResult(toolName, text, theme, Boolean(isError));
				if (taskResult) return taskResult;
			}
			const tasks = !isError && toolName === "TaskList" ? parseTaskList(text) : [];
			// Quiet commands that settle with no output (cd/mkdir…) normalize to a completed message instead of bare Done.
			const quietDone =
				!isError && toolName === "bash" && !text.trim() && isLikelyQuietCommand(args?.command);
			const rendered = tasks.length
				? taskListSummary(tasks)
				: isError
					? failureSummaryText(text)
					: quietDone
						? "command completed (no output)"
						: collapsedResultSummary({
								result,
								toolName,
								text,
								isError,
								path: typeof args?.path === "string" ? args.path : undefined,
							});
			const expandable = !expanded && (tasks.length > 0 || hasExpandableDetail(text, args));
			const hintText = showMoreHintText();
			const hintPrefix = expandable ? theme.fg("dim", " · ") : "";
			const hint = expandable ? hintPrefix + theme.fg("dim", hintText) : "";
			const hoveredHint = expandable ? hintPrefix + theme.fg("text", hintText) : "";
			if (expanded) {
				const view = renderExpandedToolResult(
					text || "",
					theme,
					Boolean(isError),
					context?.lastComponent,
					args,
					context,
					true, // mode=on: flush left, outer Box(1,1) supplies 1-cell padding
				);
				// Footer must attach directly to IoView: the mouse layer matches it by object identity, so wrapping would break hits.
				// Match collapsed phrasing: bare value without "Took".
				if (isExpandedToolIoView(view)) view.setFooter(duration || undefined);
				return view;
			}
			if (context?.state) context.state.ccstyleIoView = undefined;
			// Collapsed duration sits after summary and before expand hint (hint must stay at end of line for mouse hit-testing).
			const body = duration ? `${rendered}${theme.fg("dim", ` · ${duration}`)}` : rendered;
			let cachedWidth: number | undefined;
			let cachedLine: string | undefined;
			let cachedHoveredLine: string | undefined;
			return {
				render(width: number) {
					if (cachedLine === undefined || cachedWidth !== width) {
						cachedWidth = width;
						cachedLine = theme.fg(
							isError ? failColor : "muted",
							renderCollapsedToolResultToWidth(body, hint, width),
						);
						cachedHoveredLine = theme.fg(
							isError ? failColor : "muted",
							renderCollapsedToolResultToWidth(body, hoveredHint, width),
						);
					}
					return [isToolCallHovered(toolCallId) ? cachedHoveredLine! : cachedLine];
				},
				invalidate() {},
			};
		},
	};
}
