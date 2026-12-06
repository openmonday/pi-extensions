/**
 * Agent turn summary: tallies tool usage for an agent run and formats it as a summary.
 *
 * Categories: bash / read / edit / other (exact tool name; MCP-style names go to other). `write` maps to `edit`.
 * Counting: bash/powershell by call count; read/edit (incl. write) deduplicated by non-empty path/file_path; other by call count.
 * Failures are counted separately; also records turn duration, output tokens (tok/s = output / turn duration), and end timestamp.
 *
 * Presentation: `summarySegments` produces segments (text + semantic color) so the renderer
 * can assemble and color lines directly; `summaryMarkdown` is kept for legacy callers and tests.
 * Tail format: `· 52.5s · 30.4 tok/s`.
 * Do not render via Markdown: pi's Markdown component strips terminal escape sequences, losing semantic colors on numbers.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatDuration, formatTimestamp } from "../../utils/format.ts";
import { currentTtftMs, formatTtft } from "../shell/token-rate.ts";

/** Tool category. */
export type AgentToolCategory = "bash" | "read" | "edit" | "other";

/** Stats snapshot for a single agent turn. */
export type AgentSummaryData = {
	commands: number;
	reads: number;
	edits: number;
	others: number;
	failed: number;
	durationMs: number;
	/** Turn end timestamp (epoch ms). Persisted in entry so session restore shows the original time instead of "now". */
	endedAt: number;
	/** Total assistant output tokens for this turn; omitted in legacy persisted entries (skips tok/s segment). */
	outputTokens?: number;
	/** Time to first token in ms (from token-rate singleton); omitted when no first token was recorded. */
	ttftMs?: number;
};

export function classifyTool(toolName: string): AgentToolCategory {
	const base = toolName.split(".").pop() ?? toolName;
	if (base === "bash" || base === "powershell") return "bash";
	if (base === "read") return "read";
	if (base === "edit" || base === "write") return "edit";
	return "other";
}

function nonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function toolPath(args?: Record<string, unknown> | null): string | undefined {
	const path = args?.path ?? args?.file_path;
	return nonEmptyString(path) ? path : undefined;
}

/** Accumulates tool stats for one agent turn; instantiated on `agent_start`. */
export class AgentRunSummary {
	toolCount = 0;
	commandCount = 0;
	readFiles = new Set<string>();
	editFiles = new Set<string>();
	otherCount = 0;
	failedCount = 0;
	outputTokens = 0;

	readonly startedAt: number;

	constructor(startedAt = Date.now()) {
		this.startedAt = startedAt;
	}

	/** Called on `tool_execution_start`. */
	recordToolStart(toolName: string, args?: Record<string, unknown> | null): void {
		this.toolCount++;
		const path = toolPath(args);
		switch (classifyTool(toolName)) {
			case "bash":
				this.commandCount++;
				break;
			case "read":
				if (path) this.readFiles.add(path);
				break;
			case "edit":
				if (path) this.editFiles.add(path);
				break;
			default:
				this.otherCount++;
		}
	}

	/** Called on `tool_execution_end`; increments `failedCount` when `isError` is true. */
	recordToolResult(isError: boolean): void {
		if (isError) this.failedCount++;
	}

	/** Records assistant output tokens for this turn on `agent_end`. */
	recordUsage(outputTokens: number): void {
		if (Number.isFinite(outputTokens) && outputTokens > 0) this.outputTokens += outputTokens;
	}

	snapshot(now = Date.now()): AgentSummaryData {
		return {
			commands: this.commandCount,
			reads: this.readFiles.size,
			edits: this.editFiles.size,
			others: this.otherCount,
			failed: this.failedCount,
			durationMs: now - this.startedAt,
			endedAt: now,
			outputTokens: this.outputTokens,
		};
	}
}

const plural = (count: number) => (count === 1 ? "" : "s");

/** Output order: bash → read → edit → other → failed. */
function summaryParts(data: AgentSummaryData): string[] {
	const parts: string[] = [];
	if (data.commands) parts.push(`ran ${data.commands} command${plural(data.commands)}`);
	if (data.reads) parts.push(`read ${data.reads} file${plural(data.reads)}`);
	if (data.edits) parts.push(`edited ${data.edits} file${plural(data.edits)}`);
	if (data.others) parts.push(`${data.others} other tool${plural(data.others)}`);
	if (data.failed) parts.push(`${data.failed} failed`);
	return parts;
}

/**
 * Sum assistant output usage for this turn's messages.
 * `agent_end.messages` holds the new messages for this run (not full history), filtered by `assistant` role;
 * missing or invalid `usage.output` values are treated as 0.
 */
function sumUsageOutput(messages: readonly unknown[] | undefined): number {
	let total = 0;
	for (const raw of messages ?? []) {
		const message = raw as { role?: unknown; usage?: { output?: unknown } } | null;
		if (message?.role !== "assistant") continue;
		const output = Number(message.usage?.output);
		if (Number.isFinite(output) && output > 0) total += Math.round(output);
	}
	return total;
}

/** ms -> precise duration (1 decimal place for seconds): `52.5s` / `1m 2.5s` / `1h 3m 2.5s`. Specific to summary line; leaves shared `formatDuration` untouched. */
function formatDurationPrecise(ms: number): string {
	const totalSec = ms / 1000;
	const hours = Math.floor(totalSec / 3600);
	const minutes = Math.floor((totalSec % 3600) / 60);
	const seconds = totalSec - hours * 3600 - minutes * 60;
	if (hours > 0) return `${hours}h ${minutes}m ${seconds.toFixed(1)}s`;
	if (minutes > 0) return `${minutes}m ${seconds.toFixed(1)}s`;
	return `${seconds.toFixed(1)}s`;
}

/**
 * tok/s = output tokens / turn wall-clock seconds (same denominator as displayed duration, whole-turn average).
 * Returns null to omit when tokens are missing/0, duration < 1s, or rate rounds to 0.0.
 */
function tokenRate(data: AgentSummaryData): number | null {
	const tokens = data.outputTokens ?? 0;
	if (tokens <= 0 || data.durationMs < 1_000) return null;
	const rate = tokens / (data.durationMs / 1000);
	return rate < 0.05 ? null : rate;
}

/** Summary segment: text + semantic tone; numeric coloring is applied by the renderer. */
export type SummarySegment = { text: string; tone: "success" | "failed" };

export function summarySegments(data: AgentSummaryData): SummarySegment[] {
	const parts = summaryParts(data);
	if (parts.length === 0) return [];
	const capitalizeFirst = (part: string, first: boolean) => {
		const verb = part.match(/^[a-z]+/)?.[0] ?? "";
		return first && verb ? verb[0].toUpperCase() + verb.slice(1) + part.slice(verb.length) : part;
	};
	return parts.map((part, index) => ({
		text: capitalizeFirst(part, index === 0),
		tone: part.endsWith("failed") ? "failed" : "success",
	}));
}

/** Stats tail: with rate -> `52.5s · 30.4 tok/s · TTFT 812ms · done 6:51 PM`; without rate -> `49s · done 6:51 PM` (legacy entries missing endedAt/ttft omit those segments). */
export function summaryTail(data: AgentSummaryData): string {
	const rate = tokenRate(data);
	const ttft =
		typeof data.ttftMs === "number" && data.ttftMs > 0 ? `TTFT ${formatTtft(data.ttftMs)}` : "";
	const done =
		typeof data.endedAt === "number" && data.endedAt > 0
			? `done ${formatTimestamp(data.endedAt)}`
			: "";
	const head =
		rate !== null
			? `${formatDurationPrecise(data.durationMs)} · ${rate.toFixed(1)} tok/s`
			: formatDuration(data.durationMs);
	return [head, ttft, done].filter(Boolean).join(" · ");
}

export function summaryMarkdown(
	data: AgentSummaryData,
	colors: { success: string; failed: string } = { success: "", failed: "" },
): string {
	const segments = summarySegments(data);
	if (segments.length === 0) return "";
	const paintNumber = (code: string, part: string) =>
		code ? part.replace(/(\d+)/, `${code}$1\x1b[0m`) : part;
	const text = segments
		.map((segment) =>
			paintNumber(segment.tone === "failed" ? colors.failed : colors.success, segment.text),
		)
		.join(", ");
	const tail = summaryTail(data);
	const line = tail ? `${text} · ${tail}` : text;
	return `> *${line}*`;
}

/**
 * Bind pi events to summary stats:
 * - `before_agent_start`: reset (once per user request; `agent_start` fires repeatedly on retries/resumes)
 * - `tool_execution_start` / `end`: accumulate tool stats
 * - `agent_end`: sum assistant output usage from `event.messages` (recorded for every low-level run)
 * - `agent_settled`: emit callback (retries/recovery/queued work all finished; skips very short turns)
 */
export function bindAgentSummary(
	pi: ExtensionAPI,
	onSummary: (data: AgentSummaryData) => void,
): void {
	let summary = new AgentRunSummary();
	pi.on("before_agent_start", async () => {
		summary = new AgentRunSummary();
	});
	pi.on("tool_execution_start", async (event) => {
		summary.recordToolStart(event.toolName, event.args);
	});
	pi.on("tool_execution_end", async (event) => {
		summary.recordToolResult(event.isError === true);
	});
	pi.on("agent_end", async (event) => {
		// Defensive cast: test harness may call with no args; `messages` only exists on real AgentEndEvent.
		const messages = (event as { messages?: readonly unknown[] } | undefined)?.messages;
		summary.recordUsage(sumUsageOutput(messages));
	});
	pi.on("agent_settled", async () => {
		const data = summary.snapshot();
		// Skip ultra-short turns (< 1s and < 2 tools) to avoid noise;
		// all other turns (including pure-text long thinking/replies >= 1s) emit a turn footnote.
		if (summary.toolCount < 2 && data.durationMs < 1_000) return;
		// Read TTFT from token-rate singleton (persists across turns until next user prompt, still valid at settled);
		// leave field unset when there is no first token to preserve legacy entry shape.
		const ttft = currentTtftMs();
		if (ttft > 0) data.ttftMs = ttft;
		onSummary(data);
	});
}
