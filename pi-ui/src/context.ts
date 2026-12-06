/**
 * `/context` — what the current context window is made of.
 *
 * Uses `ctx.getContextUsage()` for the reported figure and Pi's public helpers (`estimateTokens`,
 * `formatSkillsForPrompt`, `pi.getAllTools()`, `ctx.getSystemPromptOptions()`) for the breakdown.
 * Rendering is plain themed lines: no custom overlay, no mouse handling, no preview screens.
 */

import type { Usage } from "@earendil-works/pi-ai";
import {
	type BuildSystemPromptOptions,
	type ExtensionAPI,
	type ExtensionCommandContext,
	estimateTokens,
	formatSkillsForPrompt,
	type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { config } from "./config.ts";

export type UsageTotals = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };

/** Sum token/cost usage over the branch. Tolerant of missing fields. */
export function summarizeUsage(entries: readonly unknown[]): UsageTotals {
	const totals: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	const add = (usage: Partial<Usage> | null | undefined) => {
		if (!usage || typeof usage !== "object") return;
		for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
			const value = usage[key];
			if (typeof value === "number" && Number.isFinite(value)) totals[key] += value;
		}
		const cost = usage.cost?.total;
		if (typeof cost === "number" && Number.isFinite(cost)) totals.cost += cost;
	};
	for (const entry of entries) {
		if (!entry || typeof entry !== "object") continue;
		const message = (entry as { message?: { role?: string; usage?: Partial<Usage> } }).message;
		if (message?.role === "assistant") add(message.usage);
	}
	return totals;
}

/** Health tiers used for the percentage label. */
export function contextHealth(percent: number | null): {
	label: string;
	color: "success" | "accent" | "warning" | "error" | "dim";
} {
	if (percent === null || !Number.isFinite(percent)) return { label: "Window unavailable", color: "dim" };
	if (percent >= 95) return { label: "Nearly full", color: "error" };
	if (percent >= 85) return { label: "Running low", color: "error" };
	if (percent >= 70) return { label: "Keep an eye on it", color: "warning" };
	if (percent >= 45) return { label: "Comfortable", color: "accent" };
	return { label: "Plenty of room", color: "success" };
}

/** `cache 84% hit · 120k read · 8k write`; empty when the session has no cache activity. */
export function cacheSummary(totals: UsageTotals): string {
	const read = Math.max(0, totals.cacheRead);
	const write = Math.max(0, totals.cacheWrite);
	const prompt = Math.max(0, totals.input) + read + write;
	if (prompt <= 0 || (read <= 0 && write <= 0)) return "";
	const parts = [`cache ${Math.round((read / prompt) * 100)}% hit`];
	if (read > 0) parts.push(`${formatTokens(read)} read`);
	if (write > 0) parts.push(`${formatTokens(write)} write`);
	return parts.join(" · ");
}

export function formatTokens(value: number): string {
	if (!Number.isFinite(value)) return "?";
	const n = Math.max(0, Math.round(value));
	if (n < 1000) return String(n);
	if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
	return `${(n / 1_000_000).toFixed(1)}M`;
}

export type ContextPart = { label: string; tokens: number };

/** Categories in the order they appear in the bar. */
const PART_LABELS = ["System prompt", "Memory", "Skills", "Tool definitions", "Tool results", "Messages"] as const;

/** `estimateTokens` only accepts messages; plain text (prompts, tool definitions) gets the same
 *  chars/4 heuristic it uses internally. */
function tokensFor(value: unknown): number {
	if (typeof value === "string") return Math.ceil(value.length / 4);
	try {
		const estimate = estimateTokens(value as never);
		return Number.isFinite(estimate) && estimate > 0 ? estimate : 0;
	} catch {
		return 0;
	}
}

/** Estimate a message's tokens, falling back to its serialized text. */
function messageTokens(message: unknown): number {
	try {
		const estimate = estimateTokens(message as never);
		if (Number.isFinite(estimate) && estimate > 0) return estimate;
	} catch {
		// Fall through to the text estimate.
	}
	try {
		return tokensFor(JSON.stringify(message));
	} catch {
		return 0;
	}
}

/**
 * Rough token split of the next request. Fixed surfaces (system prompt, memory, skills, tool
 * definitions) are measured from the prompt options; the rest is conversation content.
 */
export function collectContextParts(ctx: ExtensionCommandContext, tools: ToolInfo[]): ContextPart[] {
	const options = (ctx.getSystemPromptOptions?.() ?? {}) as BuildSystemPromptOptions;
	const selected = new Set(options.selectedTools ?? []);
	const activeTools = tools.filter((tool) => selected.size === 0 || selected.has(tool.name));

	const memory = (options.contextFiles ?? []).reduce((sum, file) => sum + tokensFor(file.content), 0);
	const skills = tokensFor(formatSkillsForPrompt(options.skills ?? []));
	const toolDefinitions = activeTools.reduce(
		(sum, tool) => sum + tokensFor(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters })),
		0,
	);

	let system = 0;
	let toolResults = 0;
	let messages = 0;
	try {
		for (const projected of ctx.sessionManager.buildSessionProjection().entries) {
			for (const message of projected.messages) {
				if (message.role === "system") system += tokensFor(message.content);
				else if (message.role === "toolResult") toolResults += messageTokens(message);
				else messages += messageTokens(message);
			}
		}
	} catch {
		// Projection unavailable (restoring, embedded): fixed surfaces still report.
	}

	const prompt = typeof ctx.getSystemPrompt === "function" ? ctx.getSystemPrompt() : "";
	if (system === 0 && prompt) system = tokensFor(prompt);

	return [
		{ label: PART_LABELS[0], tokens: system },
		{ label: PART_LABELS[1], tokens: memory },
		{ label: PART_LABELS[2], tokens: skills },
		{ label: PART_LABELS[3], tokens: toolDefinitions },
		{ label: PART_LABELS[4], tokens: toolResults },
		{ label: PART_LABELS[5], tokens: messages },
	];
}

/**
 * Used tokens: the reported figure when Pi has one, otherwise the measured parts. A reported
 * number that is wildly smaller than the measured content is ignored (some providers under-report).
 */
export function resolveUsedTokens(
	usage: { tokens?: number | null } | undefined,
	estimated: number,
): number {
	const reported = usage?.tokens ?? null;
	if (reported !== null && Number.isFinite(reported) && reported > 0) {
		if (estimated > 0 && reported < estimated * 0.25) return estimated;
		return reported;
	}
	return estimated;
}

const BAR_WIDTH = 30;

function renderBar(parts: readonly { label: string; tokens: number; color: string }[], used: number, width: number, theme: Theme): string {
	const filled = Math.min(width, Math.max(0, Math.round((used / 100) * width)));
	const blocks: string[] = [];
	let remaining = used;
	for (const part of parts) {
		if (remaining <= 0) break;
		const share = Math.min(remaining, part.tokens);
		const cells = Math.round((share / Math.max(1, used)) * filled);
		if (cells > 0) {
			blocks.push(theme.fg(part.color as never, "█".repeat(cells)));
			remaining -= share;
		}
	}
	const bar = blocks.join("");
	const usedWidth = bar.replace(/\u001b\[[0-9;]*m/g, "").length;
	return bar + theme.fg("dim", "░".repeat(Math.max(0, width - usedWidth)));
}

/** Line-oriented report, shared by TUI and non-interactive modes. */
export function formatContextReport(
	parts: readonly ContextPart[],
	contextWindow: number,
	used: number,
	cacheLine: string,
	theme: Theme,
	width = 80,
): string[] {
	const percent = contextWindow > 0 ? Math.min(100, Math.round((used / contextWindow) * 100)) : null;
	const health = contextHealth(percent);
	const rounded = parts.map((part) => ({ ...part, tokens: Math.round(part.tokens) }));
	const attributed = rounded.reduce((sum, part) => sum + part.tokens, 0);
	const other = Math.max(0, Math.round(used - attributed));
	const rows = other > 0 ? [...rounded, { label: "Other", tokens: other }] : rounded;
	const palette = ["accent", "warning", "success", "error", "muted", "dim", "muted"];
	const colored = rows
		.filter((row) => row.tokens > 0)
		.map((row, index) => ({ label: row.label, tokens: row.tokens, color: palette[index % palette.length]! }));

	const header = `${theme.bold("Context")} ${theme.fg(health.color, `${percent ?? "?"}%`)} ${theme.fg("dim", `(${formatTokens(used)} / ${formatTokens(contextWindow)} tokens)`)} · ${theme.fg(health.color, health.label)}`;
	const lines = [header, renderBar(colored, percent ?? 0, Math.min(BAR_WIDTH, Math.max(10, width - 4)), theme), ""];
	const labelWidth = Math.max(...colored.map((row) => row.label.length), 6);
	for (const row of colored) {
		const share = used > 0 ? Math.round((row.tokens / used) * 100) : 0;
		lines.push(
			`${theme.fg(row.color as never, "●")} ${row.label.padEnd(labelWidth)} ${formatTokens(row.tokens).padStart(7)}  ${theme.fg("dim", `${share}%`)}`,
		);
	}
	if (cacheLine) lines.push("", theme.fg("dim", cacheLine));
	return lines;
}

export default function contextCommand(pi: ExtensionAPI): void {
	pi.registerCommand("context", {
		description: "Show what the context window is made of",
		handler: async (_args, ctx) => {
			if (!config.contextCommand) {
				ctx.ui.notify("/context is disabled by pi-ui settings.", "info");
				return;
			}
			const usage = ctx.getContextUsage();
			const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
			const parts = collectContextParts(ctx, pi.getAllTools());
			const measured = parts.reduce((sum, part) => sum + part.tokens, 0);
			const used = resolveUsedTokens(usage, measured);
			let cacheLine = "";
			try {
				cacheLine = cacheSummary(summarizeUsage(ctx.sessionManager.getBranch()));
			} catch {
				cacheLine = "";
			}
			if (ctx.mode !== "tui") {
				const text = parts.map((part) => `${part.label}: ${formatTokens(part.tokens)} tokens`);
				if (cacheLine) text.push(cacheLine);
				ctx.ui.notify(text.join("\n"), "info");
				return;
			}
			const lines = formatContextReport(parts, contextWindow, used, cacheLine, ctx.ui.theme);
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
