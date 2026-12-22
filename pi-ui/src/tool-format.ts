/**
 * Shared Claude Code-style tool formatting helpers (46be1b6 aesthetic on Pi's public API).
 *
 * Covers:
 *   - Humanized tool titles + relative middle-truncated paths (`Edit src/…/app.ts`)
 *   - Smart one-line summaries for built-in, shell, search, web, subagent, codemode, ask_user, and MCP tools
 *   - Failure classification (user cancel/reject in dim vs real errors in red)
 *   - Duration formatting, bash live tail preview, and `├ Input` / `└ Output` expanded view
 */

import { posix, win32 } from "node:path";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { getLanguageFromPath, highlightCode } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set(["bash", "powershell", "pwsh", "sh", "zsh", "cmd"]);
export const ASK_USER_TOOL_NAMES: ReadonlySet<string> = new Set(["ask_user", "ask_user_question"]);
export const CODEMODE_TOOL_NAME = "codemode";
export const SUBAGENT_TOOL_NAMES: ReadonlySet<string> = new Set(["subagent", "agent", "get_subagent_result"]);

export type ToolStatus = "pending" | "launched" | "active" | "success" | "halted" | "error";

/** A successful launch or status query is not a successful child run. */
export function resultStatus(name: string, result: { details?: unknown; content?: unknown; isError?: boolean }): ToolStatus {
	const status = (result.details as { status?: unknown } | undefined)?.status;
	if (status === "stopped") return "halted";
	if (result.isError) return isUserHaltedFailure(classifyToolFailure(textFromResult(result))) ? "halted" : "error";
	if (SUBAGENT_TOOL_NAMES.has(name.toLowerCase())) {
		if (status === "background") return "launched";
		if (status === "running") return "active";
		if (status === "error") return "error";
	}
	return "success";
}

/** Collapse whitespace to one clean line, optionally clipping to `max` columns. */
export function oneLine(value: unknown, max = 160): string {
	const text = String(value ?? "")
		.replace(/\s+/g, " ")
		.trim();
	if (max <= 0 || visibleWidth(text) <= max) return text;
	return truncateToWidth(text, Math.max(1, max), "…");
}

const TOOL_LABEL_OVERRIDES: Readonly<Record<string, string>> = {
	powershell: "PowerShell",
	mcp: "MCP",
	mcpscript: "MCP Script",
	agent: "Subagent",
	agents: "Subagents",
	subagent: "Subagent",
	get_subagent_result: "Subagent Result",
	steer_subagent: "Steer Subagent",
	ask_user: "Ask User",
	ask_user_question: "Ask User",
};

/** Humanize a tool name (`web_search` -> `Web Search`, `edit` -> `Edit`). */
export function humanizeToolLabel(label: string): string {
	const brand = TOOL_LABEL_OVERRIDES[label.toLowerCase()];
	if (brand) return brand;
	return label
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[_-]+/g, " ")
		.replace(/\b\w/g, (char) => char.toUpperCase());
}

/** Humanize `mcp__server__tool` / `server:tool` into `MCP Server Tool`. */
export function humanizeMcpToolName(toolName: string): string {
	const words = toolName
		.replace(/^mcp(?:[_:-]+)+/i, "")
		.split(/[_:-]+/)
		.filter(Boolean);
	return words.length > 0
		? `MCP ${words.map((word) => word[0]!.toUpperCase() + word.slice(1)).join(" ")}`
		: "MCP";
}

export function isMcpToolName(toolName: string): boolean {
	return toolName === "mcp" || /^mcp[_:-]/i.test(toolName) || /[_:-]mcp[_:-]/i.test(toolName) || toolName.includes(":");
}

/** Convert absolute paths inside `cwd` to relative paths; keep external paths intact. */
export function displayPath(value: unknown, cwd?: string): string {
	const text = oneLine(value, 4096);
	const base = cwd ? oneLine(cwd, 4096) : "";
	const api = posix.isAbsolute(text) ? posix : win32.isAbsolute(text) ? win32 : undefined;
	if (!api || !base || !api.isAbsolute(base)) return text;
	const relative = api.relative(base, text);
	if (!relative) return api.basename(text) || ".";
	if (relative === ".." || relative.startsWith(`..${api.sep}`) || api.isAbsolute(relative)) {
		return text;
	}
	return relative;
}

/** Middle-truncate a path to `width`, preserving the trailing filename whenever possible. */
export function truncatePathToWidth(path: string, width: number): string {
	if (visibleWidth(path) <= width) return path;
	if (width <= 1) return width === 1 ? "…" : "";
	const sepIdx = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
	const filename = sepIdx >= 0 ? path.slice(sepIdx + 1) : path;
	const filenameWidth = visibleWidth(filename);
	if (sepIdx >= 0 && filenameWidth + 1 <= width) {
		const sep = path[sepIdx]!;
		const suffix = `${sep}${filename}`;
		const prefixBudget = width - visibleWidth(suffix) - 1;
		if (prefixBudget > 0) {
			const prefix = truncateToWidth(path.slice(0, sepIdx), prefixBudget, "");
			return `${prefix}…${suffix}`;
		}
		return `…${filename}`;
	}
	return truncateToWidth(path, width, "…");
}

/** Pick the first operative line of a shell script (skipping comments, set/cd/export/assignments). */
const BASH_HEADLINE_SKIP_RE =
	/^(?:#|set(?:\s|$)|cd(?:\s|$)|export(?:\s|$)|(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=|(?:\{|\}|\bdo\b|\bdone\b|\bthen\b|\bfi\b|\besac\b)$)/;

export function bashHeadline(command: unknown): string {
	const raw = String(command ?? "").trim();
	if (!raw) return "";
	const lines = raw
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	const operative = lines.find((line) => !BASH_HEADLINE_SKIP_RE.test(line)) ?? lines[0] ?? "";
	return oneLine(operative, 240);
}

/** Commands whose normal success prints nothing (`cd`, `mkdir`, `rm`, `mv`, `cp`, `touch`, `git add`, …). */
const QUIET_COMMAND_RE =
	/^\s*(?:cd|mkdir|rmdir|rm|mv|cp|ln|touch|chmod|chown|export|unset|true|git\s+(?:add|stage|checkout|switch|branch\s+-[dDmM]|stash|tag|reset|rm|mv))\b/;

export function isLikelyQuietCommand(command: unknown): boolean {
	if (typeof command !== "string") return false;
	return QUIET_COMMAND_RE.test(bashHeadline(command));
}

export type ToolCallSummary = {
	/** Bold/title label (e.g. `Edit`, `Read`, `Bash`, `Web Search`). */
	title: string;
	/** Primary target rendered in muted (path, command, query, compact args). */
	target?: string;
	/** Whether `target` is a filesystem path (enables filename-preserving middle truncation). */
	isPath?: boolean;
	/** Secondary dim suffix (e.g. ` (offset=1, limit=50)` or ` (+2)`). */
	detail?: string;
};

const GENERIC_FIELDS = [
	"command",
	"query",
	"queries",
	"url",
	"urls",
	"description",
	"prompt",
	"name",
	"library",
	"id",
	"responseId",
	"findText",
	"message",
	"subject",
] as const;

function firstArrayItem(value: unknown): { first: string; more: number } | undefined {
	if (!Array.isArray(value)) return undefined;
	let first: string | undefined;
	let count = 0;
	for (const item of value) {
		const text =
			typeof item === "string"
				? item
				: item && typeof item === "object"
					? (["query", "url", "question", "header", "name"] as const)
							.map((k) => (item as Record<string, unknown>)[k])
							.find((v): v is string => typeof v === "string" && v.length > 0)
					: undefined;
		if (!text) continue;
		count += 1;
		first ??= text;
	}
	return first !== undefined ? { first, more: count - 1 } : undefined;
}

function compactJson(value: unknown): string {
	if (!value || typeof value !== "object") return "";
	try {
		const json = JSON.stringify(value);
		return json && json !== "{}" ? oneLine(json, 140) : "";
	} catch {
		return "";
	}
}

function mcpGatewayTarget(args: Record<string, unknown>): string | undefined {
	const str = (k: string) => (typeof args[k] === "string" && args[k] ? (args[k] as string) : "");
	const server = str("server");
	const scoped = (target: string) => (server ? `${target} @ ${server}` : target);
	if (str("tool")) {
		const inner = compactJson(args.args);
		return inner ? `call ${scoped(str("tool"))} ${inner}` : `call ${scoped(str("tool"))}`;
	}
	if (str("connect")) return `connect ${str("connect")}`;
	if (str("describe")) return `describe ${scoped(str("describe"))}`;
	if (str("search")) return `search ${scoped(str("search"))}`;
	if (server) return `list ${server}`;
	if (Object.keys(args).length === 0) return "status";
	return undefined;
}

function webListTarget(one: unknown, many: unknown, unit: string, quote: boolean): string | undefined {
	const items = (Array.isArray(many) ? many : [one]).filter((v): v is string => typeof v === "string" && v.length > 0);
	if (items.length === 0) return undefined;
	const head = oneLine(quote ? JSON.stringify(items[0]) : items[0], 140);
	return items.length > 1 ? `${head} (+${items.length - 1} ${unit})` : head;
}

function shortId(id: string): string {
	return id.length > 12 ? id.slice(0, 8) : id;
}

/** Build a clean Claude Code-style title summary for any built-in, extension, or MCP tool. */
export function toolCallSummary(toolName: string, rawArgs: unknown, cwd?: string): ToolCallSummary {
	const args = rawArgs && typeof rawArgs === "object" ? (rawArgs as Record<string, unknown>) : {};
	const lower = toolName.toLowerCase();

	if (lower === "read") {
		const parts = [
			args.offset !== undefined && args.offset !== null ? `offset=${args.offset}` : "",
			args.limit !== undefined && args.limit !== null ? `limit=${args.limit}` : "",
		].filter(Boolean);
		const path = typeof args.path === "string" && args.path ? displayPath(args.path, cwd) : undefined;
		return {
			title: "Read",
			target: path,
			isPath: Boolean(path),
			detail: parts.length > 0 ? ` (${parts.join(", ")})` : undefined,
		};
	}

	if (lower === "edit") {
		const path = typeof args.path === "string" && args.path ? displayPath(args.path, cwd) : undefined;
		const edits = Array.isArray(args.edits) ? args.edits.length : 0;
		return {
			title: "Edit",
			target: path,
			isPath: Boolean(path),
			detail: edits > 1 ? ` (${edits} edits)` : undefined,
		};
	}

	if (lower === "write") {
		const path = typeof args.path === "string" && args.path ? displayPath(args.path, cwd) : undefined;
		return { title: "Write", target: path, isPath: Boolean(path) };
	}

	if (SHELL_TOOL_NAMES.has(lower)) {
		const timeout = typeof args.timeout === "number" && args.timeout > 0 ? ` (${args.timeout}s)` : undefined;
		return {
			title: humanizeToolLabel(toolName),
			target: bashHeadline(args.command) || undefined,
			detail: timeout,
		};
	}

	if (lower === "grep" || lower === "find") {
		const pattern = typeof args.pattern === "string" && args.pattern ? oneLine(args.pattern, 80) : "…";
		const scope = typeof args.path === "string" && args.path ? ` in ${displayPath(args.path, cwd)}` : "";
		return {
			title: humanizeToolLabel(toolName),
			target: `${JSON.stringify(pattern)}${scope}`,
		};
	}

	if (lower === "web_search") {
		return { title: "Web Search", target: webListTarget(args.query, args.queries, "queries", true) };
	}

	if (lower === "fetch_content") {
		return { title: "Fetch", target: webListTarget(args.url, args.urls, "URLs", false) };
	}

	if (lower === "get_search_content") {
		const target =
			typeof args.query === "string" && args.query
				? oneLine(args.query, 80)
				: typeof args.url === "string" && args.url
					? oneLine(args.url, 80)
					: typeof args.responseId === "string" && args.responseId
						? shortId(args.responseId)
						: undefined;
		return { title: "Search Content", target };
	}

	if (lower === CODEMODE_TOOL_NAME) {
		return { title: "Codemode" };
	}

	if (ASK_USER_TOOL_NAMES.has(lower)) {
		const count = Array.isArray(args.questions) ? args.questions.length : 0;
		return {
			title: "Ask User",
			detail: count > 0 ? ` (+${count})` : undefined,
		};
	}

	if (lower === "subagent" || lower === "agent") {
		const target =
			typeof args.resume === "string" && args.resume
				? `resume ${shortId(args.resume)}`
				: typeof args.description === "string" && args.description
					? oneLine(args.description, 100)
					: typeof args.prompt === "string" && args.prompt
						? oneLine(args.prompt, 100)
						: undefined;
		const badges: string[] = [];
		if (args.run_in_background === true) badges.push("background");
		if (typeof args.model === "string" && args.model.trim()) badges.push(oneLine(args.model, 32));
		if (typeof args.thinking === "string" && args.thinking.trim()) badges.push(oneLine(args.thinking, 16));
		if (args.inherit_context === true) badges.push("forked");
		return {
			title: "Subagent",
			target,
			detail: badges.length > 0 ? ` (${badges.join(" · ")})` : undefined,
		};
	}

	if (lower === "get_subagent_result") {
		const id = typeof args.id === "string" && args.id ? shortId(args.id) : undefined;
		return {
			title: humanizeToolLabel(toolName),
			target: id,
			detail: args.wait === true ? " (wait)" : undefined,
		};
	}

	if (lower === "steer_subagent") {
		const id = typeof args.id === "string" && args.id ? shortId(args.id) : undefined;
		const preview = typeof args.message === "string" && args.message.trim() ? oneLine(args.message, 48) : undefined;
		return {
			title: humanizeToolLabel(toolName),
			target: id,
			detail: preview ? ` · ${preview}` : undefined,
		};
	}

	if (lower === "mcp") {
		return { title: "MCP", target: mcpGatewayTarget(args) ?? (compactJson(args) || undefined) };
	}

	if (isMcpToolName(toolName)) {
		const target =
			typeof args.library === "string" && typeof args.query === "string"
				? `${args.library} · ${oneLine(args.query, 80)}`
				: compactJson(args) || undefined;
		return { title: humanizeMcpToolName(toolName), target };
	}

	const title = humanizeToolLabel(toolName);
	if (typeof args.pattern === "string" && args.pattern) {
		const scope = typeof args.path === "string" && args.path ? ` in ${displayPath(args.path, cwd)}` : "";
		return { title, target: `${JSON.stringify(oneLine(args.pattern, 80))}${scope}` };
	}
	for (const key of GENERIC_FIELDS) {
		const value = args[key];
		if (typeof value === "string" && value.trim()) {
			return { title, target: oneLine(value, 120) };
		}
		const arr = firstArrayItem(value);
		if (arr) {
			return {
				title,
				target: arr.more > 0 ? `${oneLine(arr.first, 100)} (+${arr.more})` : oneLine(arr.first, 120),
			};
		}
	}
	const pathValue = args.path ?? args.file_path;
	if (typeof pathValue === "string" && pathValue) {
		return { title, target: displayPath(pathValue, cwd), isPath: true };
	}
	return { title, target: compactJson(args) || undefined };
}

/** Render a title summary within `budget` columns: title gets priority, path preserves filename, detail yields first. */
export function renderToolTitle(
	summary: ToolCallSummary,
	budget: number,
	theme: Theme,
	extra?: { text: string; styled: string },
): string {
	const fg = (color: ThemeColor, text: string) => theme.fg(color, text);
	const titleText = summary.title;
	const styledTitle = theme.bold(fg("toolTitle", titleText));
	if (budget <= visibleWidth(titleText)) {
		return theme.bold(fg("toolTitle", truncateToWidth(titleText, Math.max(1, budget), "…")));
	}

	let remaining = budget - visibleWidth(titleText);
	const detailText = extra ? extra.text : (summary.detail ?? "");
	const detailStyled = extra ? extra.styled : summary.detail ? fg("dim", summary.detail) : "";
	let useDetail = false;

	// Reserve room for detail only if target still has comfortable space (or there is no target).
	const detailWidth = visibleWidth(detailText);
	if (detailWidth > 0 && detailWidth <= remaining) {
		const targetRoomAfterDetail = remaining - detailWidth - (summary.target ? 1 : 0);
		if (!summary.target || targetRoomAfterDetail >= 16) {
			useDetail = true;
			remaining -= detailWidth;
		}
	}

	let targetStyled = "";
	if (summary.target && remaining >= 6) {
		const targetBudget = remaining - 1;
		const fitted = summary.isPath
			? truncatePathToWidth(summary.target, targetBudget)
			: truncateToWidth(summary.target, targetBudget, "…");
		targetStyled = ` ${fg("muted", fitted)}`;
	}

	return `${styledTitle}${targetStyled}${useDetail ? detailStyled : ""}`;
}

// ── result & failure formatting ──────────────────────────────────────────────
const RESULT_NOTICE_RE =
	/\n+\[(?:\d+ (?:entries|matches|results) limit reached[^\]]*|\d+(?:\.\d+)?(?:B|KB|MB|GB) limit reached|Some lines truncated to \d+ chars[^\]]*)\]\s*$/;

const FAILURE_CANCELLED_RE =
	/operation was aborted|request was aborted|aborted by user|cancelled by user|user cancelled|\bcancelled\b|\bcanceled\b/i;
const FAILURE_REJECTED_RE =
	/permission (denied|rejected)|rejected by user|did not approve|approval (was )?(denied|rejected)|not approved/i;
const FAILURE_INTERRUPTED_RE =
	/interrupt requested|execution interrupted|interrupted by user|\binterrupted\b/i;
const FAILURE_PREFIX_RE = /^(error|failed|failure|cancelled|canceled|rejected|interrupted)\s*:/i;

export type ToolFailureKind = "cancelled" | "rejected" | "interrupted" | "error";

export function classifyToolFailure(text: unknown): ToolFailureKind {
	const value = String(text ?? "");
	if (FAILURE_CANCELLED_RE.test(value)) return "cancelled";
	if (FAILURE_REJECTED_RE.test(value)) return "rejected";
	if (FAILURE_INTERRUPTED_RE.test(value)) return "interrupted";
	return "error";
}

export function isUserHaltedFailure(kind: ToolFailureKind): boolean {
	return kind === "cancelled" || kind === "rejected" || kind === "interrupted";
}

export function failureSummaryText(text: unknown): string {
	const kind = classifyToolFailure(text);
	if (kind === "cancelled" || kind === "interrupted") return "Operation aborted";
	if (kind === "rejected") return "Permission rejected";
	const clean = String(text ?? "")
		.replace(/<\/?error[^>]*>/gi, "")
		.trim();
	if (!clean) return "Failed";
	const normalized = FAILURE_PREFIX_RE.test(clean) ? clean : `Error: ${clean}`;
	return oneLine(normalized, 72);
}

/** Format duration cleanly: `140ms`, `2.4s`, `1m 12s`, `1h 3m 4s`. */
export function formatToolDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "";
	const seconds = ms / 1000;
	if (seconds < 1) return `${Math.round(ms)}ms`;
	if (seconds < 60) return `${seconds.toFixed(1)}s`;
	const total = Math.floor(seconds);
	const mins = Math.floor(total / 60);
	const rem = total % 60;
	if (mins < 60) return `${mins}m ${rem}s`;
	return `${Math.floor(mins / 60)}h ${mins % 60}m ${rem}s`;
}

/** Extract plain text blocks from a tool result. */
export function textFromResult(result: { content?: unknown } | undefined): string {
	if (!Array.isArray(result?.content)) return "";
	return result.content
		.filter((block): block is { type: "text"; text: string } => Boolean(block) && typeof block === "object" && (block as { type?: unknown }).type === "text")
		.map((block) => String(block.text ?? ""))
		.join("\n");
}

/** Count meaningful output lines, ignoring trailing SDK limit notices and trailing blank lines. */
export function outputLineCount(text: string): number {
	const cleaned = text.replace(/\r\n?/g, "\n").replace(RESULT_NOTICE_RE, "").replace(/\n+$/, "");
	if (!cleaned.trim()) return 0;
	let count = 1;
	let idx = cleaned.indexOf("\n");
	while (idx !== -1) {
		count += 1;
		idx = cleaned.indexOf("\n", idx + 1);
	}
	return count;
}

/** Slice the last `limit` non-empty lines for live bash previews and concise collapsed tails. */
export function tailPreview(
	text: string,
	limit: number,
	knownTotalLines?: number,
): { total: number; hidden: number; lines: string[] } {
	const normalized = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
	if (!normalized.trim()) return { total: 0, hidden: 0, lines: [] };
	const all = normalized.split("\n");
	const total = Math.max(all.length, knownTotalLines ?? 0);
	const lines = all.length > limit ? all.slice(-limit) : all;
	return { total, hidden: Math.max(0, total - lines.length), lines };
}

/** Style `(+A -D)` count badge for write titles. */
export function styleChangeCounts(
	theme: Theme,
	added: number,
	removed: number,
): { text: string; styled: string } {
	return {
		text: ` (+${added} -${removed})`,
		styled: ` ${theme.fg("dim", "(")}${theme.fg("success", `+${added}`)} ${theme.fg("error", `-${removed}`)}${theme.fg("dim", ")")}`,
	};
}

// ── expanded `├ Input` / `└ Output` structured view ──────────────────────────
const MAX_EXPANDED_INPUT_LINES = 20;
const MAX_EXPANDED_OUTPUT_LINES = 40;

function formatInputLines(args: unknown, toolName: string): { lines: string[]; codeLanguage?: string } {
	if (!args || typeof args !== "object") return { lines: [] };
	const record = args as Record<string, unknown>;
	// Codemode: highlight the script body directly under Input.
	if (toolName.toLowerCase() === CODEMODE_TOOL_NAME && typeof record.code === "string") {
		return { lines: record.code.replace(/\n+$/, "").split("\n"), codeLanguage: "javascript" };
	}
	const lines: string[] = [];
	for (const [key, value] of Object.entries(record)) {
		if (value === undefined || value === null || value === "") continue;
		if (typeof value === "string") {
			const split = value.replace(/\r\n?/g, "\n").split("\n");
			if (split.length === 1) {
				lines.push(`${key}: ${split[0]}`);
			} else {
				lines.push(`${key}:`);
				for (const sub of split) lines.push(`  ${sub}`);
			}
		} else {
			try {
				lines.push(`${key}: ${JSON.stringify(value)}`);
			} catch {
				lines.push(`${key}: [unserializable]`);
			}
		}
	}
	return { lines };
}

/**
 * Structured expanded body matching `46be1b6`'s `ExpandedToolIoView`:
 *   ├ Input
 *   │ command: git status
 *   │
 *   └ Output
 *     M pi-ui/src/tools.ts
 */
export function renderExpandedIo(options: {
	toolName: string;
	args: unknown;
	output: string;
	isError: boolean;
	duration?: string;
	filePath?: string;
	width: number;
	theme: Theme;
}): string[] {
	const { toolName, args, output, isError, duration, filePath, width, theme } = options;
	const rows: string[] = [];
	const rail = theme.fg("dim", "│ ");
	const pad = "  ";
	const innerWidth = Math.max(10, width - 2);

	const input = formatInputLines(args, toolName);
	if (input.lines.length > 0) {
		rows.push(truncateToWidth(`${theme.fg("dim", "├ ")}${theme.fg("muted", "Input")}`, width, ""));
		const visibleInput = input.lines.slice(0, MAX_EXPANDED_INPUT_LINES);
		let styledInput = visibleInput.map((line) => theme.fg("dim", line));
		if (input.codeLanguage) {
			try {
				styledInput = highlightCode(visibleInput.join("\n"), input.codeLanguage);
			} catch {
				// Keep dim fallback.
			}
		}
		for (const line of styledInput) {
			for (const wrapped of wrapTextWithAnsi(line, innerWidth)) {
				rows.push(truncateToWidth(`${rail}${wrapped}`, width, ""));
			}
		}
		if (input.lines.length > MAX_EXPANDED_INPUT_LINES) {
			rows.push(
				truncateToWidth(
					`${rail}${theme.fg("dim", `… ${input.lines.length - MAX_EXPANDED_INPUT_LINES} more input lines`)}`,
					width,
					"",
				),
			);
		}
		rows.push(theme.fg("dim", "│"));
	}

	const outputHeader = duration
		? `${theme.fg("dim", "└ ")}${theme.fg(isError ? "error" : "muted", "Output")}${theme.fg("dim", ` · ${duration}`)}`
		: `${theme.fg("dim", "└ ")}${theme.fg(isError ? "error" : "muted", "Output")}`;
	rows.push(truncateToWidth(outputHeader, width, ""));

	const cleaned = output.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
	if (!cleaned) {
		rows.push(truncateToWidth(`${pad}${theme.fg("dim", "(no output)")}`, width, ""));
		return rows;
	}

	const rawLines = cleaned.split("\n");
	const capped = rawLines.slice(0, MAX_EXPANDED_OUTPUT_LINES);
	const language = !isError && filePath ? getLanguageFromPath(filePath) : undefined;
	let displayLines: string[];
	if (language) {
		try {
			displayLines = highlightCode(capped.join("\n"), language);
		} catch {
			displayLines = capped.map((line) => theme.fg("toolOutput", line));
		}
	} else {
		const color: ThemeColor = isError ? "error" : "toolOutput";
		displayLines = capped.map((line) => theme.fg(color, line));
	}
	for (const line of displayLines) {
		for (const wrapped of wrapTextWithAnsi(line, innerWidth)) {
			rows.push(truncateToWidth(`${pad}${wrapped}`, width, ""));
		}
	}
	if (rawLines.length > MAX_EXPANDED_OUTPUT_LINES) {
		rows.push(
			truncateToWidth(
				`${pad}${theme.fg("dim", `… ${rawLines.length - MAX_EXPANDED_OUTPUT_LINES} more lines`)}`,
				width,
				"",
			),
		);
	}
	return rows;
}
