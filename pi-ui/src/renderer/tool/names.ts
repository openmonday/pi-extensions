import { isAbsolute, posix, resolve, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { hyperlink, visibleWidth } from "@earendil-works/pi-tui";
import { config } from "../../config/config.ts";
import { resolveAgentTitle } from "../../feature/agent-titles.ts";
import { oneLine } from "../../utils/format.ts";
import { keyText } from "../../utils/keybindings.ts";
import { sanitizeToolResultText } from "../../utils/tool-result-sanitize.ts";
import { headTruncateToWidth } from "./result.ts";

/** When `toolLabelClip=0`, impose no character limit and let render-time width truncation handle it. */
function clipLimit(): number {
	return config.toolLabelClip > 0 ? config.toolLabelClip : Number.POSITIVE_INFINITY;
}

function clip(value: unknown): string {
	return oneLine(value, clipLimit());
}

/** Minimum remaining width before rendering payload (args JSON / code / path value); omit entirely below this to avoid a stray " {…". */
const MIN_PAYLOAD_WIDTH = 10;

/** Fixed brand casing overrides for tool names that `humanize` cannot derive. */
const TOOL_LABEL_OVERRIDES: Readonly<Record<string, string>> = {
	powershell: "PowerShell",
	// Two MCP entrypoints without concrete tool names: humanize like regular tools with uppercase acronym
	mcp: "MCP",
	mcpscript: "MCP Script",
	// pi-subagents' Agent tool title is "Subagent" to align with "Subagent Finished" notifications.
	agent: "Subagent",
	agents: "Subagents",
};

/**
 * Humanize tool name/label: shared implementation consolidating `humanizeToolLabel`
 * from default-mode and `humanizeToolName` from grouping.
 */
export function humanizeToolLabel(label: string): string {
	const brand = TOOL_LABEL_OVERRIDES[label.toLowerCase()];
	if (brand) return brand;
	return label
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[_-]+/g, " ")
		.replace(/\b\w/g, (char) => char.toUpperCase());
}

const AGENT_FAMILY_TOOL_NAMES = new Set([
	// tintinweb/pi-subagents (uninstalled, kept against fallback)
	"Agent",
	"Agents",
	"get_subagent_result",
	// @arhen/pi-core-subagent (7 tools; `steer_subagent` collides with tintinweb, matched by args below)
	"steer_subagent",
	"subagent",
	"subagent_status",
	"subagent_result",
	"await_subagent",
	"reply_subagent",
	"subagent_cancel",
]);

/** ID lookup keys for agent-family tools (tintinweb agent_id / arhen runId+taskId; first match goes into title). */
const AGENT_ID_KEYS: Record<string, readonly string[]> = {
	Agent: ["agent_id"],
	Agents: ["agent_id"],
	get_subagent_result: ["agent_id"],
	subagent_status: ["runId"],
	subagent_result: ["runId", "taskId"],
	await_subagent: ["runId"],
	reply_subagent: ["taskId", "runId"],
	steer_subagent: ["agent_id", "taskId", "runId"],
	subagent_cancel: ["runId"],
};

/** ID-based summary for agent-family tools; returns undefined when no ID is present to fall through to generic logic. */
function agentIdSummary(
	title: string,
	toolName: string,
	args: any,
): { main: string; detail: string } | undefined {
	const keys = AGENT_ID_KEYS[toolName];
	if (!keys) return undefined;
	const ids = keys
		.map((key) => args?.[key])
		.filter((value): value is string => typeof value === "string" && value.length > 0);
	if (ids.length === 0) return undefined;
	const [first, second] = ids;
	// tintinweb agent_id: prefer resolving to subagent title (`subagents:created` map)
	// instead of raw UUID; fall back to 8-char short ID if unmapped.
	if (toolName !== "subagent" && args?.agent_id === first) {
		const resolved = resolveAgentTitle(first);
		if (resolved) return { main: `${title} ${clip(resolved)}`, detail: "" };
		return { main: `${title} ${clip(shortAgentId(first))}`, detail: "" };
	}
	return {
		main: `${title} ${clip(first)}`,
		detail: second && second !== first ? clip(second) : "",
	};
}

/** Keep only the first 8 chars of long IDs (tintinweb agent_id is 17 chars; short IDs stay intact). */
function shortAgentId(id: string): string {
	return id.length > 12 ? id.slice(0, 8) : id;
}

/**
 * Humanize MCP tool name (consolidated from default-mode).
 * Strips `mcp` prefix segments and Title-Cases; returns "MCP" if no segments remain.
 */
export function humanizeMcpToolName(toolName: string): string {
	const words = toolName
		.replace(/^mcp(?:[_:-]+)+/i, "")
		.split(/[_:-]+/)
		.filter(Boolean);
	return words.length
		? words.map((word) => word[0]!.toUpperCase() + word.slice(1)).join(" ")
		: "MCP";
}

/** Name/title-only MCP detection (for definition-based check, see `isMcpToolDefinition` in mcp-title.ts). */
export function isMcpToolName(toolName: string, title?: string): boolean {
	if (toolName === "mcp" || /^mcp[_:-]/i.test(toolName) || /[_:-]mcp[_:-]/i.test(toolName)) {
		return true;
	}
	if (toolName.includes(":")) return true;
	if (/^ctx_/i.test(toolName)) return true;
	if (title && /^MCP(?::|\s)/.test(title.trim())) return true;
	return false;
}

function mcpArgText(value: unknown): string {
	return typeof value === "string" && value ? value : "";
}

/** Resolve target for the `name === "mcp"` proxy tool from args (reimplemented from pi-tool-display). */
function mcpProxyTarget(args: any): string {
	const tool = mcpArgText(args?.tool);
	const connect = mcpArgText(args?.connect);
	const describe = mcpArgText(args?.describe);
	const search = mcpArgText(args?.search);
	const server = mcpArgText(args?.server);
	if (tool) return server ? `call ${server}:${tool}` : `call ${tool}`;
	if (connect) return `connect ${connect}`;
	if (describe) return server ? `describe ${describe} @${server}` : `describe ${describe}`;
	if (search) return server ? `search "${search}" @${server}` : `search "${search}"`;
	if (server) return `tools ${server}`;
	return "status";
}

function mcpWithArgCount(main: string, args: any): ToolCallSummary {
	const count = args && typeof args === "object" ? Object.keys(args).length : 0;
	// `detail` includes a leading space so the title line concatenates `main + detail` (same convention as read's offset detail).
	return { main, detail: count === 0 ? " (no args)" : ` (${count} arg${count === 1 ? "" : "s"})` };
}

/**
 * MCP call summary (`MCP <target> + (N args)`), or undefined if not MCP.
 * Target prefers proxy arg parsing, then humanized name, then `MCP ` title prefix stripping.
 */
export function mcpCallSummary(
	toolName: string,
	title: string,
	args: any,
): ToolCallSummary | undefined {
	if (toolName === "mcp" && args && typeof args === "object") {
		return mcpWithArgCount(`MCP ${mcpProxyTarget(args)}`, args);
	}
	if (
		/^mcp[_:-]/i.test(toolName) ||
		/[_:-]mcp[_:-]/i.test(toolName) ||
		toolName.includes(":") ||
		/^ctx_/i.test(toolName)
	) {
		// Single-card callers already resolved the real tool name via `mcpToolTitle` (matching `title` verbatim);
		// group rows and callers without an explicit title fall back to humanization.
		const resolved = title === toolName ? title : `MCP ${humanizeMcpToolName(toolName)}`;
		return mcpWithArgCount(resolved, args);
	}
	const bareTitle = title.replace(/^MCP(?::|\s)+/i, "").trim();
	if (bareTitle !== title.trim()) {
		return mcpWithArgCount(`MCP ${bareTitle || "MCP"}`, args);
	}
	return undefined;
}

/** First operative line filter: skip comments, set, cd, export, assignments, and block keywords (adapted from pi-cc-tools). */
const BASH_HEADLINE_SKIP_RE =
	/^(?:#|set(?:\s|$)|cd(?:\s|$)|export(?:\s|$)|(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=|(?:\{|\}|\bdo\b|\bdone\b|\bthen\b|\bfi\b|\besac\b)$)/;

/**
 * Derived summary for `subagent` (arhen plans or local pi-subagents description): no UUIDs.
 * `single api-reviewer` / `parallel 3 · api-mapper` / `graph 2` / `chain 2`.
 */
function subagentSpawnPlan(args: any): string {
	if (Array.isArray(args?.chain)) return `chain ${args.chain.length}`;
	const tasks = Array.isArray(args?.tasks) ? args.tasks : [];
	if (tasks.length > 0) {
		if (tasks.length === 1) {
			const only = tasks[0];
			if (only && typeof only.agent === "string" && only.agent) return `single ${only.agent}`;
			return "single task";
		}
		const hasEdges = tasks.some((task: any) => Array.isArray(task?.needs) && task.needs.length > 0);
		const first = tasks.find((task: any) => typeof task?.agent === "string" && task.agent);
		return `${hasEdges ? "graph" : "parallel"} ${tasks.length}${first ? ` · ${first.agent}` : ""}`;
	}
	if (typeof args?.agent === "string" && args.agent) return `single ${args.agent}`;
	// local pi-subagents: `description` label, or `resume <id>`
	if (typeof args?.resume === "string" && args.resume) return `resume ${shortAgentId(args.resume)}`;
	if (typeof args?.description === "string" && args.description) return clip(args.description);
	return "launch";
}

/** pi-web-search tools: Claude-style `Web Search "q"` / `Fetch url`; list args collapse to a count. */
function webToolSummary(
	name: string,
	title: string,
	args: any,
): { main: string; detail: string; payload?: string } | undefined {
	const list = (one: unknown, many: unknown): string[] =>
		(Array.isArray(many) ? many : [one]).filter((v): v is string => typeof v === "string" && v.length > 0);
	const counted = (items: string[], unit: string, quote: boolean) =>
		items.length === 1
			? clip(quote ? JSON.stringify(items[0]) : items[0])
			: items.length > 1
				? `${clip(quote ? JSON.stringify(items[0]) : items[0])} (+${items.length - 1} ${unit})`
				: undefined;
	if (name === "web_search") {
		const payload = counted(list(args.query, args.queries), "queries", true);
		return { main: "Web Search", detail: "", payload };
	}
	if (name === "fetch_content") {
		const payload = counted(list(args.url, args.urls), "URLs", false);
		return { main: "Fetch", detail: "", payload };
	}
	if (name === "get_search_content") {
		const target = args.query ?? args.url ?? (typeof args.responseId === "string" ? args.responseId.slice(0, 8) : "");
		return { main: "Search Content", detail: "", payload: target ? clip(String(target)) : undefined };
	}
	return undefined;
}

/** default-mode (single tool card) and grouping (group card) differ in phrasing for agent/bash/grep/find/read/fallback. */
export type ToolCallSummaryVariant = "default" | "grouping";

export type ToolCallSummaryOptions = {
	/** Resolved title; defaults to `humanizeToolLabel(toolName)`. */
	title?: string;
	/** Copy variant; defaults to `"default"`. */
	variant?: ToolCallSummaryVariant;
	/** Tool execution working directory; used only to format display paths without mutating call args. */
	cwd?: string;
};

export type ToolCallSummary = {
	main: string;
	detail: string;
	/** Structured path summary so final rendering preserves the filename when truncating to width. */
	path?: { prefix: string; value: string; absolute?: string };
	/** Raw payload outside the title (full args JSON, script code, etc.), collapsed to one line and rendered in muted after the title. */
	payload?: string;
};

function pathApi(value: string) {
	if (posix.isAbsolute(value)) return posix;
	if (win32.isAbsolute(value)) return win32;
	return undefined;
}

/** Convert absolute paths inside `cwd` to relative paths; keep external paths unchanged. */
export function displayPath(value: unknown, cwd?: string): string {
	const text = oneLine(value, 4096);
	const base = cwd ? oneLine(cwd, 4096) : "";
	const api = pathApi(text);
	if (!api || !base || !api.isAbsolute(base)) return text;
	const relative = api.relative(base, text);
	if (!relative) return api.basename(text) || ".";
	if (relative === ".." || relative.startsWith(`..${api.sep}`) || api.isAbsolute(relative)) {
		return text;
	}
	return relative;
}

function headToWidth(text: string, width: number, ellipsis = ""): string {
	if (visibleWidth(text) <= width) return text;
	if (width <= 0) return "";
	const suffix = visibleWidth(ellipsis) <= width ? ellipsis : "";
	const contentWidth = width - visibleWidth(suffix);
	let head = "";
	for (const char of Array.from(text)) {
		if (visibleWidth(head + char) > contentWidth) break;
		head += char;
	}
	return head + suffix;
}

function tailToWidth(text: string, width: number): string {
	if (width <= 0) return "";
	let tail = "";
	for (const char of Array.from(text).reverse()) {
		if (visibleWidth(char + tail) > width) break;
		tail = char + tail;
	}
	return tail;
}

/** Middle-truncate a path: keep directory prefix and preserve the full filename at the end when possible. */
export function truncatePathToWidth(path: string, width: number): string {
	if (visibleWidth(path) <= width) return path;
	if (width <= 1) return width === 1 ? "…" : "";
	const separatorIndex = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
	const filename = separatorIndex >= 0 ? path.slice(separatorIndex + 1) : path;
	const filenameWidth = visibleWidth(filename);
	if (separatorIndex >= 0 && filenameWidth + 1 <= width) {
		const separator = path[separatorIndex]!;
		const suffix = `${separator}${filename}`;
		const prefixWidth = width - visibleWidth(suffix) - 1;
		const prefix = headToWidth(path.slice(0, separatorIndex), Math.max(0, prefixWidth));
		return `${prefix}…${prefix ? suffix : filename}`;
	}
	const leftWidth = Math.max(1, Math.floor((width - 1) * 0.45));
	const rightWidth = Math.max(0, width - leftWidth - 1);
	return `${headToWidth(filename, leftWidth)}…${tailToWidth(filename, rightWidth)}`;
}

/** Unified path display entry point: relativize to `cwd`, then truncate to config and available width. */
export function formatDisplayPath(value: unknown, cwd: string | undefined, width: number): string {
	return truncatePathToWidth(displayPath(value, cwd), Math.min(width, clipLimit()));
}

/** Head-and-tail summary (65% head + … + tail), measured in CJK display columns. */
function summarizeHeadTail(text: string, max: number): string {
	if (visibleWidth(text) <= max) return text;
	if (max <= 1) return "…";
	const headWidth = Math.max(1, Math.ceil(((max - 1) * 65) / 100));
	const tailWidth = Math.max(0, max - 1 - headWidth);
	return `${headToWidth(text, headWidth)}…${tailToWidth(text, tailWidth)}`;
}

/**
 * Bash headline: strip control chars and collapse whitespace, pick the first operative
 * line with head/tail preservation, and suffix multi-line scripts with `· N lines`.
 * Returns undefined on empty commands (caller falls back to default title).
 */
export function bashHeadline(command: unknown): string | undefined {
	if (typeof command !== "string" || !command.trim()) return undefined;
	const lines = command
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((line) => sanitizeToolResultText(line, 4096).replace(/\s+/g, " ").trim())
		.filter((line) => line.length > 0);
	if (lines.length === 0) return undefined;
	const operative = lines.find((line) => !BASH_HEADLINE_SKIP_RE.test(line)) ?? lines[0]!;
	const head = summarizeHeadTail(operative, clipLimit());
	return lines.length > 1 ? `${head} · ${lines.length} lines` : head;
}

/**
 * Command prefixes that rarely produce output (cd/mkdir/installs, plus PowerShell cmdlet equivalents).
 * When settled with no output, collapse to `command completed (no output)` (adapted from pi-tool-display).
 */
const QUIET_COMMAND_PREFIXES = [
	"cd",
	"mkdir",
	"rmdir",
	"rm",
	"mv",
	"cp",
	"touch",
	"chmod",
	"chown",
	"git add",
	"git checkout",
	"git switch",
	"git restore",
	"git reset",
	"git clean",
	"npm install",
	"pnpm install",
	"yarn install",
	"bun install",
	"pip install",
	"poetry install",
	"cargo fetch",
	"go mod tidy",
	"Set-Location",
	"New-Item",
	"Remove-Item",
	"Move-Item",
	"Copy-Item",
] as const;

/** Match the first `&&` / `||` / `;` segment case-insensitively against quiet prefixes. */
export function isLikelyQuietCommand(command: unknown): boolean {
	if (typeof command !== "string") return false;
	const normalized = command.trim().toLowerCase();
	if (!normalized) return false;
	const primary =
		normalized
			.split(/&&|\|\||;/)
			.map((segment) => segment.trim())
			.find((segment) => segment.length > 0) ?? "";
	if (!primary) return false;
	return QUIET_COMMAND_PREFIXES.some(
		(prefix) => primary === prefix.toLowerCase() || primary.startsWith(`${prefix.toLowerCase()} `),
	);
}

/** Render summary to final terminal width; path summaries avoid head truncation of the whole line. */
export function fitToolCallSummary(summary: ToolCallSummary, width: number): string {
	if (!summary.path) return headToWidth(summary.main, width, "…");
	const prefix = summary.path.prefix;
	const pathWidth = Math.max(0, width - visibleWidth(prefix) - 1);
	if (pathWidth <= 0) return headToWidth(prefix, width, "…");
	const shown = truncatePathToWidth(summary.path.value, Math.min(pathWidth, clipLimit()));
	return `${prefix} ${linkPath(shown, summary.path.absolute)}`;
}

/** OSC8 file hyperlink: wrap after truncation (zero-width escape, never breaks lines); raw display when disabled or missing absolute path. */
function linkPath(display: string, absolute: string | undefined): string {
	if (!config.enablePathHyperlinks || !absolute) return display;
	try {
		return hyperlink(display, pathToFileURL(absolute).toString());
	} catch {
		return display;
	}
}

/** Absolute path corresponding to display path (relative paths resolved against `cwd`); undefined on failure. */
function absoluteOf(value: unknown, cwd: string | undefined): string | undefined {
	if (typeof value !== "string" || !value) return undefined;
	try {
		if (isAbsolute(value)) return value;
		return resolve(cwd || process.cwd(), value);
	} catch {
		return undefined;
	}
}

function pathSummary(
	prefix: string,
	value: unknown,
	cwd: string | undefined,
	detail = "",
): ToolCallSummary {
	const path = displayPath(value, cwd);
	// `main` holds the title only: rendering colors prefix as title and path value as secondary, truncating middle by path structure.
	return { main: prefix, detail, path: { prefix, value: path, absolute: absoluteOf(value, cwd) } };
}

/** Tools whose input argument is a shell command. */
export const SHELL_TOOL_NAMES = new Set(["bash", "powershell", "pwsh", "sh", "zsh", "cmd"]);

/** Built-in search tools: keep "…" placeholder when pattern is missing (invalid call). */
const SEARCH_TOOL_NAMES = new Set(["grep", "find"]);

/**
 * Generic summary field precedence shared by default and grouping.
 * Previously maintained separately (causing grouping to miss PowerShell `command` and array args);
 * `path` is omitted from this chain so `pathSummary` handles cwd relativization and middle truncation.
 */
const GENERIC_SUMMARY_FIELDS = [
	"agent_id",
	"command",
	"query",
	"queries",
	"claim",
	"question",
	"questions",
	"url",
	"urls",
	"responseId",
	"findText",
	"name",
	"tool_use_id",
	"toolCallId",
	"id",
	"subject",
	"taskId",
	"task_id",
	"message",
	"description",
	"prompt",
] as const;

/** Extract from generic field chain: use strings directly; for arrays, take the first displayable item and note remaining count. */
type SummaryValue = { text: string; more: number; input: boolean };

function arrayItemText(item: unknown): string | undefined {
	if (typeof item === "string" && item) return item;
	if (!item || typeof item !== "object") return undefined;
	for (const key of ["query", "url", "question", "header", "name"] as const) {
		const text = (item as Record<string, unknown>)[key];
		if (typeof text === "string" && text) return text;
	}
	return undefined;
}

function summaryFieldValue(value: unknown): SummaryValue | undefined {
	if (typeof value === "string" && value) return { text: value, more: 0, input: true };
	if (!Array.isArray(value)) return undefined;
	let first: string | undefined;
	let count = 0;
	for (const item of value) {
		const text = arrayItemText(item);
		if (!text) continue;
		count += 1;
		first ??= text;
	}
	return first === undefined ? undefined : { text: first, more: count - 1, input: true };
}

/** Extract from generic field chain; returns undefined when no usable field is found so caller can degrade further. */
function genericSummary(title: string, args: any): ToolCallSummary | undefined {
	for (const key of GENERIC_SUMMARY_FIELDS) {
		const found = summaryFieldValue(args[key]);
		if (!found) continue;
		// Append (+N) after clipping so a long first item does not crowd out the count
		const more = found.more > 0 ? ` (+${found.more})` : "";
		return { main: title, detail: "", payload: `${clip(found.text)}${more}` };
	}
	return undefined;
}

/**
 * Single tool call summary (`{ main, detail }`).
 *
 * Both variants share the same lookup chain, differing only where necessary
 * for named branches such as read/agent/skill/task.
 */
export function toolCallSummary(
	toolName: string,
	args: any,
	opts: ToolCallSummaryOptions = {},
): ToolCallSummary {
	const title = opts.title ?? humanizeToolLabel(toolName);
	const variant = opts.variant ?? "default";
	if (!args || typeof args !== "object") return { main: title, detail: "" };
	const name = toolName.toLowerCase();

	// MCP entrypoints follow mcp-adapter's title style (adapter's `formatMcpProxyToolCallLines`):
	// `MCP <action> <target>` / `MCP Script <code>`, more readable than dumping raw JSON args
	if (name === "mcp") {
		const gateway = mcpGatewaySummary(title, args);
		if (gateway) return gateway;
	}
	if (name === "mcpscript") {
		const code = typeof args.code === "string" && args.code ? clip(args.code) : "";
		return code ? { main: title, detail: "", payload: code } : { main: title, detail: "" };
	}
	// Built-in codemode: show tool name only in title. Scripts are long and clutter the first line;
	// expand Input to read the code, and read nested call rows to see what ran.
	if (name === "codemode") return { main: title, detail: "" };

	const value = (fallback: string, ...keys: string[]) => {
		const found = keys.map((key) => args[key]).find((item) => typeof item === "string" && item);
		return { main: title, detail: "", payload: clip(found || fallback) };
	};

	if (variant === "default" && AGENT_FAMILY_TOOL_NAMES.has(toolName)) {
		if (name === "subagent") return { main: `${title} ${subagentSpawnPlan(args)}`, detail: "" };
		const idSummary = agentIdSummary(title, toolName, args);
		if (idSummary) return idSummary;
	}
	if (name === "agent" || name === "agents") {
		const displayName = args.subagent_type ?? args.agent_type ?? args.agent;
		const description =
			typeof args.description === "string" ? oneLine(args.description, clipLimit()) : "";
		if (typeof displayName === "string" && displayName) {
			// Put type into title and `· description` as muted payload: identical across single cards and group rows.
			return {
				main: `${title} ${displayName}`,
				detail: "",
				payload: description ? `\u00b7 ${description}` : undefined,
			};
		}
		return value(name === "agent" ? "launch agent" : "launch agents", "description", "prompt");
	}
	if (variant === "grouping" && name === "subagent") {
		return { main: `${title} ${subagentSpawnPlan(args)}`, detail: "" };
	}
	if (variant === "grouping" && AGENT_FAMILY_TOOL_NAMES.has(toolName)) {
		return (
			agentIdSummary(title, toolName, args) ?? value("agent task", "runId", "agent_id", "taskId")
		);
	}
	if (name === "skill") return value("run skill", "name");
	if (name === "enterplanmode" || name === "enter_plan_mode") {
		return { main: title, detail: "", payload: "enable read-only planning" };
	}
	// MCP: respect real tool name resolved via `mcpToolTitle` on single cards (passed via `opts.title`);
	// without an explicit title, fall back to local humanized MCP line.
	if (opts.title === undefined) {
		const mcp = mcpCallSummary(toolName, title, args);
		if (mcp) return mcp;
	}
	if (name === "exitplanmode" || name === "exit_plan_mode") {
		return { main: title, detail: "", payload: "present plan" };
	}
	if (name === "taskcreate") return value("create task", "subject");
	if (name === "tasklist") return { main: title, detail: "", payload: "task list" };
	if (name === "taskget" || name === "taskupdate") {
		return value("task", "taskId", "task_id");
	}
	if (name === "taskoutput" || name === "taskstop") {
		return value("background task", "task_id", "taskId");
	}
	if (name === "taskexecute") {
		const ids = Array.isArray(args.task_ids)
			? args.task_ids
			: Array.isArray(args.taskIds)
				? args.taskIds
				: [];
		const summary = ids.length
			? `${ids[0]}${ids.length > 1 ? ` (+${ids.length - 1} tasks)` : ""}`
			: "start tasks";
		return { main: title, detail: "", payload: summary };
	}
	if (toolName === "read") {
		const details = [
			args.offset !== undefined ? `offset=${args.offset}` : "",
			args.limit !== undefined ? `limit=${args.limit}` : "",
		].filter(Boolean);
		const detail = details.length ? ` (${details.join(", ")})` : "";
		if (typeof args.path === "string" && args.path) {
			return pathSummary(variant === "grouping" ? "Read" : title, args.path, opts.cwd, detail);
		}
		return {
			main: variant === "grouping" ? "Read" : title,
			detail,
			payload: variant === "grouping" ? "..." : undefined,
		};
	}
	if (variant === "grouping") {
		if (toolName === "grep") {
			const pattern = clip(args.pattern || "...");
			return {
				main: `Grep ${JSON.stringify(pattern)}${args.path ? ` in ${clip(args.path)}` : ""}`,
				detail: "",
			};
		}
		if (toolName === "find") {
			const pattern = clip(args.pattern || "...");
			return {
				main: `Find ${JSON.stringify(pattern)}${args.path ? ` in ${clip(args.path)}` : ""}`,
				detail: "",
			};
		}
	}
	if (variant === "grouping" && SHELL_TOOL_NAMES.has(name)) {
		// Keep placeholder on group rows when `command` is missing rather than showing a bare title like single cards
		return value("...", "command");
	}

	// Search tools: pattern is primary text, path is scope; both variants share the same format
	if (typeof args.pattern === "string" || SEARCH_TOOL_NAMES.has(name)) {
		const pattern = clip(args.pattern || "...");
		const scope = typeof args.path === "string" && args.path ? ` in ${clip(args.path)}` : "";
		return { main: title, detail: "", payload: `${JSON.stringify(pattern)}${scope}` };
	}

	const web = webToolSummary(name, title, args);
	if (web) return web;

	const generic = genericSummary(title, args);
	if (generic) return generic;

	const preferredPath = args.path ?? args.file_path;
	if (typeof preferredPath === "string" && preferredPath) {
		return pathSummary(title, preferredPath, opts.cwd);
	}

	// For args unrecognized by the field chain (namespaced proxy tool+args, custom third-party keys, etc.),
	// show compact JSON args instead of a bare title; gateway and script shapes are handled above
	const payload = jsonArgs(args);
	return payload ? { main: title, detail: "", payload } : { main: title, detail: "" };
}

/**
 * MCP gateway summary `mcp <action> <target>`: mirrors mcp-adapter's `formatMcpProxyToolCallLines`
 * for faster scanning than JSON args; adds `instructions` which the adapter omits (it falls
 * through to `mcp status` there). Returns undefined for unrecognized args to fall back to JSON
 * rather than guessing `status`.
 */
function mcpGatewaySummary(title: string, args: any): ToolCallSummary | undefined {
	const text = (value: unknown) => (typeof value === "string" && value ? value : "");
	const tool = text(args.tool);
	const connect = text(args.connect);
	const describe = text(args.describe);
	const instructions = text(args.instructions);
	const search = text(args.search);
	const server = text(args.server);
	const action = text(args.action);
	const scoped = (target: string) => (server ? `${target} @ ${server}` : target);

	if (action === "ui-messages") return { main: title, detail: "", payload: action };
	if (tool) {
		const argsPayload = innerArgsPayload(args.args);
		const payload = argsPayload ? `call ${scoped(tool)} ${argsPayload}` : `call ${scoped(tool)}`;
		return { main: title, detail: "", payload };
	}
	if (connect) return { main: title, detail: "", payload: `connect ${connect}` };
	if (describe) return { main: title, detail: "", payload: `describe ${scoped(describe)}` };
	if (instructions) return { main: title, detail: "", payload: `instructions ${instructions}` };
	if (search) {
		const flags = [
			args.regex === true ? "regex" : "",
			args.includeSchemas === false ? "schemas hidden" : "",
		].filter(Boolean);
		return {
			main: title,
			detail: flags.length ? ` (${flags.join(", ")})` : "",
			payload: `search ${scoped(search)}`,
		};
	}
	if (server) return { main: title, detail: "", payload: `list ${server}` };
	if (action) return { main: title, detail: "", payload: action };
	if (Object.keys(args).length === 0) return { main: title, detail: "", payload: "status" };
	return undefined;
}

/** Inner tool args for gateway `call`: stringify objects to one-line JSON; pass JSON strings through without double-escaping. */
function innerArgsPayload(value: unknown): string {
	if (typeof value === "string") return value ? clip(value) : "";
	if (!value || typeof value !== "object") return "";
	return jsonArgs(value);
}

/** Serialize args to one-line JSON; return "" for empty objects or unserializable values. */
function jsonArgs(args: any): string {
	try {
		const json = JSON.stringify(args);
		return json && json !== "{}" ? clip(json) : "";
	} catch {
		return "";
	}
}

/**
 * Title line content: `main` is the tool identity in `toolTitle` color; path values and
 * payloads (args JSON, script code, command, query, etc.) are inputs in `muted`.
 * Title gets width priority and payload takes the remainder, tail-truncated when wide or
 * omitted completely if less than `MIN_PAYLOAD_WIDTH` remains.
 */
export function renderToolSummary(
	summary: ToolCallSummary,
	width: number,
	fg: (color: ThemeColor, text: string) => string,
): string {
	const title = fitToolCallSummary(summary, width);
	const styledTitle = colorTitlePrefix(summary, title, fg);
	if (!summary.payload) return styledTitle;
	const room = width - visibleWidth(title);
	return room >= MIN_PAYLOAD_WIDTH
		? `${styledTitle}${fg("muted", headTruncateToWidth(` ${summary.payload}`, room))}`
		: styledTitle;
}

/**
 * CC convention: bold/accent title for tool name, uncolored path (OSC8 hyperlink only).
 * When `fitted` starts with `prefix`, color only `prefix` and leave the rest (including
 * OSC8 sequences) untouched; if `prefix` itself was truncated, color the whole line.
 */
function colorTitlePrefix(
	summary: ToolCallSummary,
	fitted: string,
	fg: (color: ThemeColor, text: string) => string,
): string {
	const prefix = summary.path?.prefix;
	if (!prefix || !fitted.startsWith(prefix)) return fg("toolTitle", fitted);
	return fg("toolTitle", prefix) + fitted.slice(prefix.length);
}

let toolTuiFullscreen: boolean | undefined;

export function setToolTuiFullscreen(value: boolean): void {
	toolTuiFullscreen = value;
}

export function isToolTuiFullscreen(): boolean {
	return toolTuiFullscreen !== false;
}

/** Default expand shortcut (`app.tools.expand`) display label; falls back to `ctrl+o` when unset. */
export function expandShortcutText(): string {
	return keyText("app.tools.expand") || "ctrl+o";
}

export function showMoreHintText(): string {
	return isToolTuiFullscreen() ? "click to show more" : `${expandShortcutText()} to show more`;
}

/** Safety cap hint on large expanded diffs: click a second time to render all lines. */
export function renderAllHintText(): string {
	return "click to render all";
}

/** Collapse hint on expanded cards, symmetric with `showMoreHintText` in collapsed state. */
export function collapseHintText(): string {
	return isToolTuiFullscreen() ? "↑ Collapse" : `${expandShortcutText()} to collapse`;
}

/** Whether a plain line contains the expanded collapse hint (used for expanded hint hover hit-testing). */
export function isCollapseHintLine(plainLine: string): boolean {
	return plainLine.includes(collapseHintText());
}
