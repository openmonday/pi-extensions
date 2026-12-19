/**
 * Two line footer: where you are, what it costs.
 *
 *   ~/projects/agent/pi-extensions  main              claude-opus-5-5 · medium
 *   29% of 1.0M   $4.00   cache 98%                           code
 *
 * Design rules (why it is quieter than one row of telemetry):
 * - Group by question, not by data source: identity on line 1, running state and cost on line 2.
 * - Only the things that change a decision get color: context pressure, active mode, and cost thresholds.
 * - One format per number: context always reads as `used% of window`, cache always reads as a hit rate.
 * - Anything at zero is omitted entirely rather than printed as `0.0%` / `W0`.
 */

import type { ExtensionContext, ReadonlyFooterDataProvider, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";

export type FooterStats = {
	/** Tokens sent to the model this session. */
	input: number;
	/** Tokens generated. */
	output: number;
	/** Prompt tokens served from cache. */
	cacheRead: number;
	/** Prompt tokens written to cache. */
	cacheWrite: number;
	/** Session cost in USD. */
	cost: number;
	/** Context tokens used and the active window. */
	contextUsed: number;
	contextWindow: number;
};

export type FooterInfo = {
	cwd: string;
	branch: string | null;
	model: string;
	thinkingLevel?: string;
	/** Texts set through ctx.ui.setStatus(), in insertion order. */
	statuses: string[];
};

/** Compact token count: 187, 1.5k, 153k, 1.2M — never more than four significant characters. */
export function formatTokens(value: number): string {
	if (!Number.isFinite(value) || value <= 0) return "0";
	if (value < 1000) return String(Math.round(value));
	if (value < 1_000_000) {
		const k = value / 1000;
		return `${k < 10 ? k.toFixed(1) : Math.round(k)}k`;
	}
	return `${(value / 1_000_000).toFixed(1)}M`;
}

/** `~/projects/x` under $HOME, otherwise the absolute path. */
export function shortenPath(cwd: string, home = process.env.HOME ?? ""): string {
	if (!cwd) return "";
	if (home && (cwd === home || cwd.startsWith(`${home}/`))) return `~${cwd.slice(home.length)}`;
	return cwd;
}

/** Fill ratio of the context bar, 0–1. */
export function contextRatio(used: number, window: number): number {
	if (!Number.isFinite(used) || !Number.isFinite(window) || window <= 0) return 0;
	return Math.min(1, Math.max(0, used / window));
}

/** Color for the context gauge: calm until it starts to matter. */
export function contextColor(ratio: number): "dim" | "accent" | "warning" | "error" {
	if (ratio >= 0.95) return "error";
	if (ratio >= 0.8) return "warning";
	if (ratio >= 0.5) return "accent";
	return "dim";
}

/** Context percentage plus window size; no bar cells competing with the conversation. */
export function contextGauge(used: number, window: number, theme: Theme): string {
	if (!Number.isFinite(window) || window <= 0) return theme.fg("dim", "context ?");
	const ratio = contextRatio(used, window);
	const color = contextColor(ratio);
	const percent = theme.fg(color, `${Math.round(ratio * 100)}%`);
	const windowLabel = window >= 1000 ? theme.fg("dim", ` of ${formatTokens(window)}`) : "";
	return `${percent}${windowLabel}`;
}

const ANSI_RE = /\x1b\[/;
const MODE_STATUS_RE = /^([◆◇])\s+([\w-]+)$/;

/**
 * Normalize extension status text into the footer's quiet palette.
 * Already-styled statuses (containing ANSI escapes) pass through untouched; plain mode
 * markers (including legacy diamonds) use Nerd Font lock icons.
 */
export function formatStatus(status: string, theme: Theme): string {
	const trimmed = status.trim();
	if (!trimmed) return "";
	if (ANSI_RE.test(trimmed)) return status;
	const mode = MODE_STATUS_RE.exec(trimmed);
	if (mode) {
		const locked = mode[1] === "◆" || mode[1] === "";
		const name = mode[2]!.trim();
		if (!name) return "";
		const marker = locked ? theme.fg("accent", "") : theme.fg("dim", "");
		return `${marker} ${theme.fg("muted", name)}`;
	}
	return theme.fg("muted", trimmed);
}

/** Cache hit rate over all prompt tokens; omitted when caching never kicked in. */
export function cacheHitRate(stats: FooterStats): number | null {
	const read = Math.max(0, stats.cacheRead);
	const write = Math.max(0, stats.cacheWrite);
	const prompt = Math.max(0, stats.input) + read + write;
	if (prompt <= 0 || (read <= 0 && write <= 0)) return null;
	return Math.round((read / prompt) * 100);
}

/** Cost color: neutral until it crosses a threshold a user would want to notice. */
function costColor(cost: number): "dim" | "muted" | "warning" {
	if (cost >= 10) return "warning";
	if (cost >= 1) return "muted";
	return "dim";
}

function joinGroups(groups: readonly string[], separator: string, theme: Theme): string {
	return groups.filter(Boolean).join(theme.fg("dim", separator));
}

/** Keep the tail of a long path (`…/agent/pi-extensions`) so the project name survives. */
export function tailPath(path: string, max: number): string {
	if (visibleWidth(path) <= max) return path;
	if (max <= 1) return "…";
	let out = "";
	for (let index = path.length - 1; index >= 0; index--) {
		const next = path[index]! + out;
		if (visibleWidth(`…${next}`) > max) break;
		out = next;
	}
	// Start the tail at a directory boundary rather than mid-segment.
	const boundary = out.indexOf("/");
	const tail = boundary > 0 ? out.slice(boundary) : out;
	return visibleWidth(`…${tail}`) <= max ? `…${tail}` : `…${out}`;
}

/**
 * Identity row: path, branch, then the model and thinking level on the right.
 * When the row is too narrow for both, the model drops first, then the branch, then the path
 * shrinks from the left — nothing is cut mid-word.
 */
export function renderIdentityRow(info: FooterInfo, width: number, theme: Theme): string {
	const model = theme.fg("muted", info.model || "no model");
	const thinking = info.thinkingLevel ? theme.fg("dim", ` · ${info.thinkingLevel}`) : "";
	const right = model + thinking;

	let branch = info.branch ? theme.fg("accent", info.branch) : "";
	let left = joinGroups([theme.fg("muted", shortenPath(info.cwd)), branch], "  ", theme);
	if (visibleWidth(left) + visibleWidth(right) + 2 <= width) {
		const pad = width - visibleWidth(left) - visibleWidth(right);
		return left + " ".repeat(pad) + right;
	}
	branch = "";
	left = theme.fg("muted", shortenPath(info.cwd));
	if (visibleWidth(left) + visibleWidth(right) + 2 <= width) {
		const pad = width - visibleWidth(left) - visibleWidth(right);
		return left + " ".repeat(pad) + right;
	}
	return theme.fg("muted", tailPath(shortenPath(info.cwd), width));
}

/**
 * Stats row: context usage, extension statuses, cost, cache hit rate.
 * Groups drop from least to most important when the terminal is narrow, so context usage
 * always survives.
 */
export function renderStatsRow(info: FooterInfo, stats: FooterStats, width: number, theme: Theme): string {
	const gauge = contextGauge(stats.contextUsed, stats.contextWindow, theme);
	const cost = stats.cost > 0 ? theme.fg(costColor(stats.cost), `$${stats.cost.toFixed(2)}`) : "";
	const hit = cacheHitRate(stats);
	const cache = hit === null ? "" : `${theme.fg("dim", "cache")} ${theme.fg("muted", `${hit}%`)}`;
	const mode = info.statuses.find((status) => MODE_STATUS_RE.test(status.trim()));
	const right = mode ? formatStatus(mode, theme) : "";
	const statuses = info.statuses.filter((status) => status !== mode).map((status) => formatStatus(status, theme)).filter(Boolean);

	// Context usage is the floor; if even the full label does not fit, shrink it to the percent.
	let primary = gauge;
	if (visibleWidth(gauge) > width) {
		const ratio = contextRatio(stats.contextUsed, stats.contextWindow);
		const short = stats.contextWindow > 0 ? `${Math.round(ratio * 100)}%` : "?";
		if (short.length > width) return "";
		primary = theme.fg(contextColor(ratio), short);
	}
	const base = visibleWidth(primary) <= width ? [primary] : [];
	const reserve = right && visibleWidth(primary) + 2 + visibleWidth(right) <= width ? visibleWidth(right) + 2 : 0;
	// Add the rest only while the row still fits, in the order a reader would drop them.
	const fitting: string[] = [];
	for (const group of [...statuses, cost, cache]) {
		if (!group) continue;
		const next = [...base, ...fitting, group];
		if (visibleWidth(joinGroups(next, "   ", theme)) > width - reserve) continue;
		fitting.push(group);
	}
	const left = joinGroups([...base, ...fitting], "   ", theme);
	return reserve ? left + " ".repeat(width - visibleWidth(left) - visibleWidth(right)) + right : left;
}

/** Both rows, ready for the footer component. */
export function renderFooter(info: FooterInfo, stats: FooterStats, width: number, theme: Theme): string[] {
	return [renderIdentityRow(info, width, theme), renderStatsRow(info, stats, width, theme)];
}

// ---- Installation -------------------------------------------------------


import type { TUI } from "@earendil-works/pi-tui";
import { summarizeUsage } from "./context.ts";

/** Cache keyed by what actually changes the numbers. */
function createStatsReader(ctx: ExtensionContext): () => FooterStats {
	let cachedKey = "";
	let cached: FooterStats | undefined;
	return () => {
		const usage = ctx.getContextUsage();
		const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
		let entryCount = 0;
		let leafId = "";
		try {
			entryCount = ctx.sessionManager.getBranch().length;
			leafId = ctx.sessionManager.getLeafId?.() ?? "";
		} catch {
			entryCount = 0;
		}
		const key = `${entryCount}:${leafId}:${contextWindow}:${usage?.tokens ?? "?"}`;
		if (cached && cachedKey === key) return cached;
		let totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
		try {
			totals = summarizeUsage(ctx.sessionManager.getBranch());
		} catch {
			// Unreadable session (restoring): keep zeros rather than failing the footer.
		}
		cached = {
			input: totals.input,
			output: totals.output,
			cacheRead: totals.cacheRead,
			cacheWrite: totals.cacheWrite,
			cost: totals.cost,
			contextUsed: usage?.tokens ?? totals.input + totals.output,
			contextWindow,
		};
		cachedKey = key;
		return cached;
	};
}

/** Serialize every input that affects rendered footer lines so state changes cannot hit stale cache entries. */
function footerCacheKey(info: FooterInfo, stats: FooterStats, width: number): string {
	return JSON.stringify([
		width,
		info.cwd,
		info.branch,
		info.model,
		info.thinkingLevel ?? "",
		info.statuses,
		stats.input,
		stats.output,
		stats.cacheRead,
		stats.cacheWrite,
		stats.cost,
		stats.contextUsed,
		stats.contextWindow,
	]);
}

type FooterComponent = {
	render(width: number): string[];
	invalidate(): void;
	dispose(): void;
};

export function createFooterComponent(
	ctx: ExtensionContext,
	tui: TUI,
	theme: Theme,
	footerData: ReadonlyFooterDataProvider,
): FooterComponent {
	const readStats = createStatsReader(ctx);
	let cached: string[] = [];
	let cachedWidth = -1;
	let cachedKey = "";

	const unsubscribe = footerData.onBranchChange?.(() => {
		cachedWidth = -1;
		tui.requestRender();
	});

	const info = (): FooterInfo => ({
		cwd: ctx.cwd ?? process.cwd(),
		branch: footerData.getGitBranch?.() ?? null,
		model: ctx.model?.id ?? "",
		thinkingLevel: ctx.thinkingLevel,
		statuses: [...(footerData.getExtensionStatuses?.() ?? new Map()).values()].filter(Boolean),
	});

	return {
		render(width: number): string[] {
			const stats = readStats();
			const describe = info();
			const key = footerCacheKey(describe, stats, width);
			if (cachedWidth === width && cachedKey === key) return cached;
			cached = renderFooter(describe, stats, width, theme);
			cachedWidth = width;
			cachedKey = key;
			return cached;
		},
		invalidate() {
			cachedWidth = -1;
		},
		dispose() {
			unsubscribe?.();
		},
	};
}

/** One line summary for non-TUI modes (`-p`, JSON) where a live footer makes no sense. */
export function footerSummary(ctx: ExtensionContext): string {
	const stats = createStatsReader(ctx)();
	const usage = stats.contextWindow > 0 ? `${Math.round((stats.contextUsed / stats.contextWindow) * 100)}% of ${stats.contextWindow}` : "context ?";
	return [
		shortenPath(ctx.cwd ?? process.cwd()),
		`↑${stats.input} ↓${stats.output}`,
		usage,
		stats.cost > 0 ? `$${stats.cost.toFixed(2)}` : "",
	].filter(Boolean).join("  ");
}
