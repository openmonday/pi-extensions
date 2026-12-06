/**
 * Claude Code-style tool cards (`46be1b6` aesthetic rebuilt cleanly on Pi's public extension API).
 *
 * Uses `renderShell: "self"` so every tool renders borderless without Pi's heavy shaded box:
 *   ` ✓ Edit src/app.ts`
 *   `   ⎿ +2 -1`
 *   `     12 ▌│ const a = 1;`
 *   `     12 ▌│ const a = 2;`
 *
 *   ` ✓ Read pi-ui/src/editor.ts (offset=1, limit=100)`
 *   `   ⎿ Read 100 lines`
 *
 *   ` ✓ Bash npm --prefix pi-ui test`
 *   `   ⎿ 14 lines returned · 1.2s`
 *
 *   ` ✓ Ask User (+2)`
 *   ` ├ Auth -> OAuth`
 *   ` └ Deploy -> Staging`
 *
 *   ` ✓ Codemode`
 *   ` ├ ✓ Read pi-ui/src/header.ts`
 *   ` └ ✓ Edit pi-ui/src/header.ts · 120ms`
 *
 * All built-in, extension, and MCP tools get unified Claude Code-style cards while preserving
 * specialized tools that already own `renderShell: "self"`.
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

type ToolRenderContext = Parameters<NonNullable<ToolRenderers["renderResult"]>>[3];
import { type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	type DiffRow,
	parseDiff,
	renderDiff,
	renderDiffHeader,
	rowsForContent,
	summarizeDiff,
} from "./diff.ts";
import {
	ASK_USER_TOOL_NAMES,
	CODEMODE_TOOL_NAME,
	SHELL_TOOL_NAMES,
	classifyToolFailure,
	failureSummaryText,
	formatToolDuration,
	isLikelyQuietCommand,
	isUserHaltedFailure,
	oneLine,
	outputLineCount,
	renderExpandedIo,
	renderToolTitle,
	tailPreview,
	textFromResult,
	toolCallSummary,
} from "./tool-format.ts";

/** Collapsed diff rows before the `… N more lines` hint. */
const COLLAPSED_DIFF_LINES = 12;
/** Collapsed live bash tail lines while running. */
const LIVE_BASH_PREVIEW_LINES = 5;
/** Max nested calls shown in a collapsed codemode tree. */
const CODEMODE_COLLAPSED_CALLS = 8;
/** Duration threshold above which non-shell tools also display timing. */
const SLOW_TOOL_MS = 1000;
/** Shared Braille spinner cadence for running tools. */
const SPINNER_INTERVAL_MS = 80;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

const TITLE_INDENT = " ";
const RESULT_PREFIX = "   ⎿ ";
const RESULT_CONTINUATION = "     ";
const TREE_INDENT = " ";

type ToolState = {
	startedAt?: number;
	endedAt?: number;
	animTimer?: ReturnType<typeof setTimeout>;
	visualState?: "pending" | "success" | "error" | "halted";
};

function stateOf(context: ToolRenderContext | undefined): ToolState {
	if (!context) return {};
	if (!context.state || typeof context.state !== "object") {
		(context as { state: ToolState }).state = {};
	}
	return context.state as ToolState;
}

function stopSpinner(state: ToolState): void {
	if (!state.animTimer) return;
	clearTimeout(state.animTimer);
	state.animTimer = undefined;
}

function scheduleSpinner(context: ToolRenderContext | undefined): void {
	if (!context || typeof context.invalidate !== "function") return;
	const state = stateOf(context);
	if (state.animTimer) return;
	state.animTimer = setTimeout(() => {
		state.animTimer = undefined;
		context.invalidate();
	}, SPINNER_INTERVAL_MS);
	(state.animTimer as unknown as { unref?: () => void }).unref?.();
}

function spinnerGlyph(now = Date.now()): string {
	return SPINNER_FRAMES[Math.floor(now / SPINNER_INTERVAL_MS) % SPINNER_FRAMES.length]!;
}

/** Width cap keeping wide terminals comfortable to scan (matching 46be1b6 `toolViewportWidth`). */
function viewportWidth(width: number): number {
	return Math.max(1, Math.min(width, Math.max(Math.floor(width * 0.88), width - 12)));
}

function cachedComponent(renderRows: (width: number) => string[], dynamic = false): Component {
	let cachedWidth = -1;
	let cached: string[] | undefined;
	return {
		render(width: number): string[] {
			if (!dynamic && cached !== undefined && cachedWidth === width) return cached;
			const safeWidth = Math.max(1, width);
			cached = renderRows(safeWidth).map((line) => truncateToWidth(line, safeWidth, ""));
			cachedWidth = width;
			return cached;
		},
		invalidate() {
			cachedWidth = -1;
			cached = undefined;
		},
	};
}

function expandHint(context: ToolRenderContext | undefined): string {
	const key = context?.keyText?.("app.tools.expand");
	return key ? `${key} to expand` : "click to expand";
}

function resolveDuration(toolName: string, context: ToolRenderContext | undefined, isPartial: boolean): string {
	const state = stateOf(context);
	const isShell = SHELL_TOOL_NAMES.has(toolName.toLowerCase());
	if (isPartial) {
		if (!isShell || state.startedAt === undefined) return "";
		const elapsed = Date.now() - state.startedAt;
		return elapsed >= 1000 ? formatToolDuration(elapsed) : "";
	}
	const ms =
		typeof context?.durationMs === "number"
			? context.durationMs
			: state.startedAt !== undefined && state.endedAt !== undefined
				? state.endedAt - state.startedAt
				: undefined;
	if (ms === undefined) return "";
	if (!isShell && ms < SLOW_TOOL_MS) return "";
	return formatToolDuration(ms);
}

// ── edit / write diff cards ──────────────────────────────────────────────────
type EditArgs = { path?: string; edits?: Array<{ oldText?: string; newText?: string }> };
type WriteArgs = { path?: string; content?: string };

function editDiffRows(details: EditToolDetails | undefined, args: EditArgs): DiffRow[] {
	const diff = typeof details?.diff === "string" ? details.diff : "";
	if (diff.trim()) {
		const rows = parseDiff(diff);
		if (rows.length > 0) return rows;
	}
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

function renderDiffCard(
	rows: DiffRow[],
	options: {
		path: string | undefined;
		label?: string;
		expanded: boolean;
		theme: Theme;
		context: ToolRenderContext | undefined;
	},
): Component {
	const summary = summarizeDiff(rows);
	return cachedComponent((width) => {
		const usable = viewportWidth(width);
		const headerWidth = Math.max(12, usable - 3);
		const header = `   ${renderDiffHeader(summary, headerWidth, options.theme, {
			label: options.label,
		})}`;
		const diffBudget = Math.max(20, usable - RESULT_CONTINUATION.length);
		const body = renderDiff(rows, {
			width: diffBudget,
			filePath: options.path,
			expanded: options.expanded,
			collapsedLines: COLLAPSED_DIFF_LINES,
			theme: options.theme,
			expandHint: expandHint(options.context),
		});
		return [header, ...body.map((line) => `${RESULT_CONTINUATION}${line}`)];
	});
}

// ── ask_user / ask_user_question Q&A tree ────────────────────────────────────
type AskUserAnswer = {
	questionIndex?: unknown;
	question?: unknown;
	kind?: unknown;
	answer?: unknown;
	selected?: unknown;
	other?: unknown;
	notes?: unknown;
};

function extractAskUserAnswers(result: { details?: unknown }): Array<{ question: string; answer: string; notes?: string }> {
	const details = result.details as { questions?: unknown[]; answers?: unknown[] } | undefined;
	if (!Array.isArray(details?.answers)) return [];
	const questions = Array.isArray(details.questions) ? details.questions : [];
	return details.answers.map((raw, idx) => {
		const ans = (raw ?? {}) as AskUserAnswer;
		const q = (questions[idx] ?? {}) as { question?: unknown; title?: unknown; options?: Array<{ label?: unknown }> };
		let questionText = typeof ans.question === "string" ? ans.question.trim() : "";
		if (!questionText) {
			questionText =
				(typeof q.question === "string" && q.question.trim()) ||
				(typeof q.title === "string" && q.title.trim()) ||
				`Question ${idx + 1}`;
		}
		let answerText = "";
		if (Array.isArray(ans.selected)) {
			const opts = Array.isArray(q.options) ? q.options : [];
			const labels = ans.selected
				.map((item) =>
					typeof item === "number"
						? typeof opts[item]?.label === "string"
							? opts[item]!.label!.trim()
							: ""
						: typeof item === "string"
							? item.trim()
							: "",
				)
				.filter(Boolean);
			if (typeof ans.other === "string" && ans.other.trim()) labels.push(ans.other.trim());
			answerText = labels.join(", ");
		}
		if (!answerText && typeof ans.answer === "string") answerText = ans.answer.trim();
		const notes = typeof ans.notes === "string" && ans.notes.trim() ? ans.notes.trim() : undefined;
		return { question: questionText, answer: answerText || "(no answer)", notes };
	});
}

function renderAskUserTree(
	entries: ReadonlyArray<{ question: string; answer: string; notes?: string }>,
	expanded: boolean,
	theme: Theme,
): Component {
	return cachedComponent((width) => {
		const usable = viewportWidth(width);
		if (entries.length === 0) return [`${RESULT_PREFIX}${theme.fg("muted", "Answered")}`];
		const rows: string[] = [];
		for (let i = 0; i < entries.length; i++) {
			const item = entries[i]!;
			const branch = i === entries.length - 1 ? "└ " : "├ ";
			const qText = oneLine(item.question, expanded ? 160 : 52);
			const aText = oneLine(item.answer, expanded ? 160 : 60);
			rows.push(
				truncateToWidth(
					`${TREE_INDENT}${theme.fg("dim", branch)}${theme.fg("muted", qText)}${theme.fg("dim", " → ")}${theme.fg("text", aText)}`,
					usable,
					"…",
				),
			);
			if (expanded && item.notes) {
				const cont = i === entries.length - 1 ? "  " : "│ ";
				rows.push(
					truncateToWidth(
						`${TREE_INDENT}${theme.fg("dim", `${cont}notes: ${oneLine(item.notes, 140)}`)}`,
						usable,
						"…",
					),
				);
			}
		}
		return rows;
	});
}

// ── codemode nested call tree ────────────────────────────────────────────────
type CodemodeCall = {
	name?: unknown;
	args?: unknown;
	status?: unknown;
	durationMs?: unknown;
	error?: unknown;
};

const CODEMODE_HEADER_RE = /^Script (completed|failed)\nWall time [\d.]+\s*(?:seconds|s)\nOutput:\n?/;

function codemodeOutput(result: { content?: unknown }): string {
	return textFromResult(result).replace(CODEMODE_HEADER_RE, "").trim();
}

function parseCodemodeArgs(raw: unknown): unknown {
	if (raw && typeof raw === "object") return raw;
	if (typeof raw === "string") {
		try {
			return JSON.parse(raw);
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function renderCodemodeTree(
	result: { details?: unknown; content?: unknown },
	options: { isPartial: boolean; theme: Theme; cwd?: string },
): Component {
	const details = result.details as { calls?: unknown } | undefined;
	const calls: CodemodeCall[] = Array.isArray(details?.calls) ? details.calls : [];
	const outLines = outputLineCount(codemodeOutput(result));

	return cachedComponent((width) => {
		const usable = viewportWidth(width);
		if (calls.length === 0) {
			const label = options.isPartial
				? "Running script…"
				: outLines > 0
					? `${outLines} ${outLines === 1 ? "line" : "lines"} output`
					: "Done";
			return [`${RESULT_PREFIX}${options.theme.fg("muted", label)}`];
		}

		const hidden = Math.max(0, calls.length - CODEMODE_COLLAPSED_CALLS);
		const visible = hidden > 0 ? calls.slice(-CODEMODE_COLLAPSED_CALLS) : calls;
		const rows: string[] = [];
		if (hidden > 0) {
			rows.push(`${TREE_INDENT}${options.theme.fg("dim", `├ … ${hidden} earlier call${hidden === 1 ? "" : "s"}`)}`);
		}
		for (let i = 0; i < visible.length; i++) {
			const call = visible[i]!;
			const isLast = i === visible.length - 1 && outLines === 0;
			const branch = isLast ? "└ " : "├ ";
			const status = String(call.status ?? (options.isPartial ? "running" : "ok"));
			const icon =
				status === "error"
					? options.theme.fg("error", "✗")
					: status === "running"
						? options.theme.fg("dim", spinnerGlyph())
						: options.theme.fg("success", "✓");
			const name = typeof call.name === "string" && call.name ? call.name : "tool";
			const summary = toolCallSummary(name, parseCodemodeArgs(call.args), options.cwd);
			const dur =
				typeof call.durationMs === "number" && call.durationMs >= 200
					? ` · ${formatToolDuration(call.durationMs)}`
					: "";
			const prefix = `${TREE_INDENT}${options.theme.fg("dim", branch)}${icon} `;
			const budget = Math.max(10, usable - visibleWidth(prefix));
			const title = renderToolTitle(
				summary,
				budget,
				options.theme,
				dur ? { text: dur, styled: options.theme.fg("dim", dur) } : undefined,
			);
			rows.push(`${prefix}${title}`);
		}
		if (outLines > 0) {
			rows.push(
				`${TREE_INDENT}${options.theme.fg("dim", "└ ")}${options.theme.fg("muted", `${outLines} ${outLines === 1 ? "line" : "lines"} output`)}`,
			);
		}
		return rows;
	}, options.isPartial);
}

// ── subagent structured progress (`pi-subagents` AgentDetails) ───────────────
type SubagentDetails = {
	agentId?: unknown;
	status?: unknown;
	toolUses?: unknown;
	durationMs?: unknown;
	activity?: unknown;
	error?: unknown;
};

function renderSubagentCollapsed(details: SubagentDetails, theme: Theme): Component | undefined {
	if (typeof details.status !== "string") return undefined;
	const status = details.status;
	const parts: string[] = [];
	if (typeof details.toolUses === "number" && details.toolUses > 0) {
		parts.push(`${details.toolUses} tool use${details.toolUses === 1 ? "" : "s"}`);
	}
	if (typeof details.durationMs === "number" && details.durationMs >= 0) {
		parts.push(formatToolDuration(details.durationMs));
	}
	const stats = parts.join(" · ");
	const tail = (head: string) => (stats ? `${head} · ${stats}` : head);

	if (status === "running") {
		const activity = typeof details.activity === "string" && details.activity.trim() ? `${details.activity.trim()}…` : "Working…";
		return cachedComponent(() => [`${RESULT_PREFIX}${theme.fg("muted", tail(activity))}`], true);
	}
	if (status === "background") {
		const id = typeof details.agentId === "string" && details.agentId ? ` · ID: ${details.agentId}` : "";
		return cachedComponent(() => [`${RESULT_PREFIX}${theme.fg("muted", tail(`Running in background${id}`))}`]);
	}
	if (status === "completed" || status === "steered") {
		const label = status === "steered" ? "Wrapped up (turn limit)" : "Done";
		return cachedComponent(() => [`${RESULT_PREFIX}${theme.fg("muted", tail(label))}`]);
	}
	if (status === "stopped") {
		return cachedComponent(() => [`${RESULT_PREFIX}${theme.fg("dim", tail("Stopped"))}`]);
	}
	const errText = typeof details.error === "string" && details.error.trim() ? oneLine(details.error, 72) : "Failed";
	return cachedComponent(() => [`${RESULT_PREFIX}${theme.fg("error", tail(`Error: ${errText}`))}`]);
}

// ── collapsed single-line result summary ─────────────────────────────────────
function collapsedSummary(
	toolName: string,
	result: { details?: unknown; content?: unknown },
	text: string,
	args: Record<string, unknown>,
): string {
	const lower = toolName.toLowerCase();
	if (lower === "read") {
		const details = result.details as ReadToolDetails | undefined;
		const lines = outputLineCount(text);
		const unit = `${lines} ${lines === 1 ? "line" : "lines"}`;
		const truncated = details?.truncation?.truncated
			? ` (truncated from ${details.truncation.totalLines ?? "?"})`
			: "";
		return `Read ${unit}${truncated}`;
	}
	if (SHELL_TOOL_NAMES.has(lower)) {
		const details = result.details as BashToolDetails | undefined;
		const total = details?.truncation?.totalLines ?? outputLineCount(text);
		if (total === 0) {
			return isLikelyQuietCommand(args.command) ? "command completed (no output)" : "Done";
		}
		const truncated = details?.truncation?.truncated ? " (truncated)" : "";
		return `${total} ${total === 1 ? "line" : "lines"} returned${truncated}`;
	}
	const lines = outputLineCount(text);
	if (lines === 0) return "Done";
	return `${lines} ${lines === 1 ? "line" : "lines"} returned`;
}

const OWNED_TOOL_NAMES: ReadonlySet<string> = new Set([
	"read",
	"edit",
	"write",
	"grep",
	"find",
	"ls",
	"bash",
	"powershell",
	"pwsh",
	"sh",
	"zsh",
	"cmd",
	"codemode",
	"ask_user",
	"ask_user_question",
	"subagent",
	"agent",
]);

// ── public resolver ──────────────────────────────────────────────────────────
/**
 * Claude Code-style `renderShell: "self"` tool renderers for built-in, extension, and MCP tools.
 * Built-in/owned tools (including Pi's native `edit`, which itself declares `renderShell: "self"`)
 * always get the Claude Code card; unknown third-party tools that explicitly declare `renderShell: "self"`
 * keep their custom framing.
 */
export function createToolRenderers(): ToolRendererResolver {
	return (toolName, next) => {
		const inherited = next();
		const lower = toolName.toLowerCase();
		if (inherited?.renderShell === "self" && !OWNED_TOOL_NAMES.has(lower)) return inherited;

		return {
			...inherited,
			renderShell: "self",
			renderCall(rawArgs: unknown, theme: Theme, context: ToolRenderContext): Component {
				const state = stateOf(context);
				if (context?.executionStarted && state.startedAt === undefined) {
					state.startedAt = Date.now();
				}
				const isPending = context?.isPartial === true || (context?.executionStarted === true && state.visualState === undefined);
				if (!isPending && state.visualState === undefined && context?.isPartial === false) {
					state.visualState = context.isError ? "error" : "success";
				}
				const running = isPending && context?.executionStarted === true;
				if (running) scheduleSpinner(context);
				else stopSpinner(state);

				const summary = toolCallSummary(toolName, rawArgs, context?.cwd);

				return cachedComponent((width) => {
					const usable = viewportWidth(width);
					let icon: string;
					if (isPending) {
						icon = running ? theme.fg("accent", spinnerGlyph()) : theme.fg("dim", "●");
					} else if (state.visualState === "halted") {
						icon = theme.fg("dim", "○");
					} else if (state.visualState === "error" || context?.isError) {
						icon = theme.fg("error", "✗");
					} else {
						icon = theme.fg("success", "✓");
					}
					const lead = `${TITLE_INDENT}${icon} `;
					const budget = Math.max(8, usable - visibleWidth(lead));
					const title = renderToolTitle(summary, budget, theme);
					return [`${lead}${title}`];
				}, running);
			},
			renderResult(
				result,
				options: ToolRenderResultOptions,
				theme: Theme,
				context: ToolRenderContext,
			): Component {
				const state = stateOf(context);
				const isError = Boolean(context?.isError);
				const args = (context?.args && typeof context.args === "object" ? context.args : {}) as Record<string, unknown>;

				if (!options.isPartial) {
					stopSpinner(state);
					const rawText = textFromResult(result as { content?: unknown });
					const halted = isError && isUserHaltedFailure(classifyToolFailure(rawText));
					const subStatus = (result.details as SubagentDetails | undefined)?.status;
					state.visualState = halted || subStatus === "stopped" ? "halted" : isError ? "error" : "success";
					if (state.startedAt !== undefined && state.endedAt === undefined) {
						state.endedAt = Date.now();
					}
				} else {
					state.visualState = "pending";
				}

				const duration = resolveDuration(toolName, context, options.isPartial);

				// Subagent structured progress (`pi-subagents` AgentDetails).
				if ((lower === "subagent" || lower === "agent") && result.details && typeof result.details === "object") {
					if (!options.expanded) {
						const sub = renderSubagentCollapsed(result.details as SubagentDetails, theme);
						if (sub) return sub;
					}
				}

				// Codemode: nested call tree while running or collapsed; full Input/Output when expanded.
				if (lower === CODEMODE_TOOL_NAME) {
					if (options.expanded) {
						const output = codemodeOutput(result as { content?: unknown });
						return cachedComponent((width) =>
							renderExpandedIo({
								toolName,
								args,
								output,
								isError,
								duration,
								width: viewportWidth(width),
								theme,
							}).map((line) => `${TREE_INDENT}${line}`),
						);
					}
					return renderCodemodeTree(result as { details?: unknown; content?: unknown }, {
						isPartial: options.isPartial,
						theme,
						cwd: context?.cwd,
					});
				}

				// Ask User: Q&A tree in both collapsed and expanded states.
				if (ASK_USER_TOOL_NAMES.has(lower) && !options.isPartial && !isError) {
					const answers = extractAskUserAnswers(result as { details?: unknown });
					if (answers.length > 0) {
						return renderAskUserTree(answers, options.expanded, theme);
					}
				}

				// Running / partial state.
				if (options.isPartial) {
					const text = textFromResult(result as { content?: unknown });
					if (SHELL_TOOL_NAMES.has(lower)) {
						const details = result.details as BashToolDetails | undefined;
						const live = tailPreview(text, LIVE_BASH_PREVIEW_LINES, details?.truncation?.totalLines);
						if (live.total > 0) {
							return cachedComponent((width) => {
								const usable = viewportWidth(width);
								const rows: string[] = [];
								if (live.hidden > 0) {
									rows.push(
										`${RESULT_PREFIX}${theme.fg("dim", `… (${live.hidden} earlier line${live.hidden === 1 ? "" : "s"})`)}`,
									);
									for (const line of live.lines) {
										rows.push(truncateToWidth(`${RESULT_CONTINUATION}${theme.fg("muted", line)}`, usable, "…"));
									}
								} else {
									for (let i = 0; i < live.lines.length; i++) {
										const prefix = i === 0 ? RESULT_PREFIX : RESULT_CONTINUATION;
										rows.push(truncateToWidth(`${prefix}${theme.fg("muted", live.lines[i]!)}`, usable, "…"));
									}
								}
								return rows;
							}, true);
						}
					}
					const suffix = duration ? theme.fg("dim", ` · ${duration}`) : "";
					return cachedComponent(
						() => [`${RESULT_PREFIX}${theme.fg("muted", "Pending…")}${suffix}`],
						true,
					);
				}

				// Settled error: classify user-halted actions (dim) vs real failures (red).
				const text = textFromResult(result as { content?: unknown });
				if (isError) {
					const kind = classifyToolFailure(text);
					const color = isUserHaltedFailure(kind) ? "dim" : "error";
					if (options.expanded) {
						return cachedComponent((width) =>
							renderExpandedIo({
								toolName,
								args,
								output: text || failureSummaryText(text),
								isError: !isUserHaltedFailure(kind),
								duration,
								width: viewportWidth(width),
								theme,
							}).map((line) => `${TREE_INDENT}${line}`),
						);
					}
					const dur = duration ? theme.fg("dim", ` · ${duration}`) : "";
					return cachedComponent(
						() => [`${RESULT_PREFIX}${theme.fg(color, failureSummaryText(text))}${dur}`],
					);
				}

				// Edit / Write: rich syntax-highlighted tinted unified diff card with inline word highlights.
				if (lower === "edit") {
					const editArgs = args as EditArgs;
					const rows = editDiffRows(result.details as EditToolDetails | undefined, editArgs);
					return renderDiffCard(rows, {
						path: editArgs.path,
						expanded: options.expanded,
						theme,
						context,
					});
				}
				if (lower === "write") {
					const writeArgs = args as WriteArgs;
					const rows = rowsForContent(String(writeArgs.content ?? ""));
					return renderDiffCard(rows, {
						path: writeArgs.path,
						label: "written",
						expanded: options.expanded,
						theme,
						context,
					});
				}

				// Expanded view for all other tools: structured `├ Input` / `└ Output` tree.
				if (options.expanded) {
					const filePath = typeof args.path === "string" ? args.path : undefined;
					return cachedComponent((width) =>
						renderExpandedIo({
							toolName,
							args,
							output: text,
							isError: false,
							duration,
							filePath: lower === "read" ? filePath : undefined,
							width: viewportWidth(width),
							theme,
						}).map((line) => `${TREE_INDENT}${line}`),
					);
				}

				// Collapsed single-line `   ⎿ <summary> · <duration> · <expand hint>`.
				const summary = collapsedSummary(toolName, result as { details?: unknown; content?: unknown }, text, args);
				const hasBody = text.trim().length > 0 || Object.keys(args).length > 0;
				return cachedComponent((width) => {
					const usable = viewportWidth(width);
					const dur = duration ? theme.fg("dim", ` · ${duration}`) : "";
					const hint = hasBody ? theme.fg("dim", ` · ${expandHint(context)}`) : "";
					const full = `${RESULT_PREFIX}${theme.fg("muted", summary)}${dur}${hint}`;
					if (visibleWidth(full) <= usable) return [full];
					const withoutHint = `${RESULT_PREFIX}${theme.fg("muted", summary)}${dur}`;
					return [truncateToWidth(withoutHint, usable, "…")];
				});
			},
		};
	};
}
