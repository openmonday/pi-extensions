/**
 * Custom startup header: animated π mascot + model/cwd + Loaded resource panel.
 *
 * Mascot + Loaded counting ported from cc-my-pi's `extensions/claude-header/`
 * (MIT, Tim van den Hoorn); mascot concept inspired by
 * Phoobobo/pi-claude-code-tui (MIT, Phoobobo). Layout, gradient removal and
 * the native-hints right column are original to this package.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { InteractiveMode, VERSION } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { config } from "../../config/config.ts";
import { stripAnsi } from "../../utils/ansi-text.ts";
import { shortenCwd } from "../../utils/format.ts";
import { setInjectedKeybindings } from "../../utils/keybindings.ts";
import {
	EARLY_STARTUP_HEADER_PATCH,
	EARLY_STARTUP_HEADER_SWAP_KEY,
	patchRegistry,
} from "../../utils/patch-keys.ts";
import { collectLoadedStats, type LoadedStats, resolveAgentDir } from "./loaded-stats.ts";
import { PI_MASCOT_FRAME_COUNT, piMascotFrame } from "./mascot.ts";
import { createQuietStartupFile } from "./quiet-startup.ts";

// Two-column layout: left = mascot + model/cwd, right = Getting started + Loaded.
const TWO_COL_GAP = 3; // ` │ `
// Left column ~= 30% of inner width, clamped to [24, 44]; right column takes the rest and is always wider.
const MIN_LEFT_WIDTH = 24;
const MAX_LEFT_WIDTH = 44;
const MIN_RIGHT_WIDTH = 24;

/** Mascot animation interval: 13 frames finish in ~1.5 seconds. */
const MASCOT_ANIMATION_INTERVAL_MS = 120;
const MASCOT_LAST_FRAME = PI_MASCOT_FRAME_COUNT - 1;

/** Process-wide animation flag: skip replaying on in-process reload/resume re-mount and jump to last frame. */
const HEADER_ANIMATED = Symbol.for("pi-claude-code:header-animated");

function headerAnimatedThisProcess(): boolean {
	return (globalThis as Record<symbol, unknown>)[HEADER_ANIMATED] === true;
}

function markHeaderAnimated(): void {
	(globalThis as Record<symbol, unknown>)[HEADER_ANIMATED] = true;
}

/**
 * Process-shared animation controller (`globalThis`). The header factory may be rebuilt
 * multiple times (`/reload`, dual instances, Pi internal re-mounts); all instances share
 * one frame counter and timer so newcomers resume from the current frame rather than restarting
 * from 0, guaranteeing convergence to the final frame (accent freeze) within 1.5s wall-clock.
 */
type HeaderAnimShared = {
	frame: number;
	done: boolean;
	timer: ReturnType<typeof setInterval> | undefined;
	sinks: Set<() => void>;
};
const HEADER_ANIM = Symbol.for("pi-claude-code:header-anim");

export function headerAnimState(): HeaderAnimShared {
	const g = globalThis as Record<symbol, unknown>;
	let state = g[HEADER_ANIM] as HeaderAnimShared | undefined;
	if (!state) {
		state = { frame: 0, done: false, timer: undefined, sinks: new Set() };
		g[HEADER_ANIM] = state;
	}
	return state;
}

/** For tests/debugging: reset shared animation state. */
export function resetHeaderAnimation(): void {
	const state = headerAnimState();
	if (state.timer) clearInterval(state.timer);
	state.frame = 0;
	state.done = false;
	state.timer = undefined;
	state.sinks.clear();
	(globalThis as Record<symbol, unknown>)[HEADER_ANIMATED] = false;
}

function repaintHeaderSinks(): void {
	for (const repaint of headerAnimState().sinks) {
		try {
			repaint();
		} catch {
			/* ignore dead tui */
		}
	}
}

/** Ensure the single tick timer is running; stops itself and marks done at the final frame. Exported for tests. */
export function ensureHeaderAnimTick(): void {
	const state = headerAnimState();
	if (state.done || state.timer) return;
	state.timer = setInterval(() => {
		if (state.frame < MASCOT_LAST_FRAME) {
			state.frame++;
			repaintHeaderSinks();
		} else {
			if (state.timer) clearInterval(state.timer);
			state.timer = undefined;
			state.done = true;
			markHeaderAnimated();
			repaintHeaderSinks();
		}
	}, MASCOT_ANIMATION_INTERVAL_MS);
	(state.timer as unknown as { unref?: () => void }).unref?.();
}

function renderMascotLines(
	palette: { accent: (s: string) => string; muted: (s: string) => string },
	frame: number,
): string[] {
	return piMascotFrame(frame, palette);
}

// ---- Layout helpers (box-drawing skeleton follows cc-my-pi/pi-claude-code-tui, MIT) ----

function center(text: string, width: number): string {
	if (width <= 0) return "";
	const w = visibleWidth(text);
	if (w >= width) return truncateToWidth(text, width, "…");
	return `${" ".repeat(Math.floor((width - w) / 2))}${text}`;
}

function padRight(text: string, width: number, ellipsis = ""): string {
	const clipped = truncateToWidth(text, width, ellipsis);
	return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

function headerColumnWidths(innerWidth: number): {
	leftWidth: number;
	rightWidth: number;
	useRight: boolean;
} {
	const single = { leftWidth: innerWidth, rightWidth: 0, useRight: false };
	if (innerWidth <= 0) return { leftWidth: 0, rightWidth: 0, useRight: false };
	if (innerWidth < MIN_LEFT_WIDTH + TWO_COL_GAP + MIN_RIGHT_WIDTH) return single;
	const leftWidth = Math.min(
		MAX_LEFT_WIDTH,
		Math.max(MIN_LEFT_WIDTH, Math.round(innerWidth * 0.3)),
	);
	const rightWidth = innerWidth - TWO_COL_GAP - leftWidth;
	if (rightWidth < MIN_RIGHT_WIDTH || rightWidth <= leftWidth) return single;
	return { leftWidth, rightWidth, useRight: true };
}

function borderLine(
	left: string,
	label: string,
	right: string,
	width: number,
	paint: (text: string) => string,
): string {
	if (width <= 1) return "";
	if (width < 8 || label.length === 0) {
		return paint(truncateToWidth(left + "─".repeat(Math.max(0, width - 2)) + right, width, ""));
	}
	const before = "─── ";
	const after = " ─────";
	const fixedWidth = visibleWidth(before) + visibleWidth(label) + visibleWidth(after);
	const fill = Math.max(0, width - 2 - fixedWidth);
	return `${paint(left)}${paint(before)}${label}${paint(after)}${paint("─".repeat(fill))}${paint(right)}`;
}

function boxedLine(content: string, width: number, paint: (text: string) => string): string {
	if (width <= 2) return truncateToWidth(content, width, "");
	return `${paint("│")}${padRight(content, width - 2)}${paint("│")}`;
}

function twoColumn(
	left: string,
	right: string,
	leftWidth: number,
	rightWidth: number,
	paint: (text: string) => string,
): string {
	// Truncate right column with ellipsis when too wide; left column is already centered and not truncated.
	return `${padRight(left, leftWidth)} ${paint("│")} ${padRight(right, rightWidth, "…")}`;
}

// ---- Text formatting (from pi-claude-code-tui, MIT) ----

function formatCwd(cwd: string, home: string = homedir()): string {
	return shortenCwd(cwd, home);
}

function formatModelLabel(model: { provider?: string; id?: string } | null | undefined): string {
	if (!model?.id) return "Default model";
	return model.provider ? `${model.provider}/${model.id}` : model.id;
}

function formatThinkingLabel(level: string): string {
	return level === "off" ? "off" : level;
}

// ---- Right-column copy ----

/** Loaded resource summary lines; shows ellipsis while scanning. Returns bare counts for caller to title. */
function renderLoadedLines(
	stats: LoadedStats | undefined,
	theme: { fg(name: string, text: string): string },
): { counts: string; aggregate: string } {
	if (!stats) {
		return { counts: theme.fg("muted", "…"), aggregate: "" };
	}
	const parts = [
		`${stats.skills.user + stats.skills.project} skills`,
		`${stats.prompts.user + stats.prompts.project} prompts`,
		`${stats.extensions.user + stats.extensions.project} extensions`,
	];
	if (stats.mcpServers > 0) parts.push(`${stats.mcpServers} mcp servers`);
	const global = stats.skills.user + stats.prompts.user + stats.extensions.user;
	const project = stats.skills.project + stats.prompts.project + stats.extensions.project;
	return {
		counts: theme.fg("muted", parts.join(" · ")),
		aggregate: theme.fg("muted", `${global} global · ${project} project`),
	};
}

export type HeaderMeta = {
	model?: { provider?: string; id?: string } | null;
	thinkingLevel?: string;
	cwd?: string;
	/** AGENTS.md presence flag: `Aa`=global+project, `A`=global only, `a`=project only, `""`=none. */
	agentsFlag?: string;
	/** Slogan copy (empty string disables); color uses the independent `sloganColor` slot. */
	slogan?: string;
	sloganColor?: string;
};

/** AGENTS.md flag (adapted from pi-cc-header's Aa/a): cached per cwd with the same lifecycle as stats. */
let cachedAgentsFlag: string | undefined;
let cachedAgentsFlagCwd: string | undefined;

export function resolveAgentsFlag(cwd: string, agentDir: string): string {
	if (cachedAgentsFlag !== undefined && cachedAgentsFlagCwd === cwd) return cachedAgentsFlag;
	let flag = "";
	try {
		const hasGlobal = existsSync(join(agentDir, "AGENTS.md"));
		const hasProject = !!cwd && existsSync(join(cwd, "AGENTS.md"));
		flag = hasGlobal && hasProject ? "Aa" : hasGlobal ? "A" : hasProject ? "a" : "";
	} catch {
		flag = "";
	}
	cachedAgentsFlag = flag;
	cachedAgentsFlagCwd = cwd;
	return flag;
}

/** Startup tips: rotating pool of right-column hints, one chosen at random per process (all correspond to repo features). */
const STARTUP_TIPS = [
	"Run /ccstyle to configure the look — Tab switches to Advanced for the rest",
	"Run /context to inspect context usage",
	"Click 'show more' to expand long tool cards",
	"Ctrl+O browses the full session transcript",
	"Run /ccstyle diag when something looks off",
];

let startupTip: string | undefined;

export function pickStartupTip(): string {
	if (!startupTip) startupTip = STARTUP_TIPS[Math.floor(Math.random() * STARTUP_TIPS.length)]!;
	return startupTip;
}

/** For tests: reset AGENTS flag cache and tip selection for deterministic cases. */
export function resetHeaderMetaCache(): void {
	cachedAgentsFlag = undefined;
	cachedAgentsFlagCwd = undefined;
	startupTip = undefined;
}

export function renderHeaderLines(
	width: number,
	theme: {
		getFgAnsi(name: string): string;
		fg(name: string, text: string): string;
		bold(text: string): string;
	},
	frame: number = MASCOT_LAST_FRAME,
	stats?: LoadedStats,
	meta: HeaderMeta = {},
): string[] {
	const paint = (s: string) => theme.fg("accent", s);
	const muted = (s: string) => theme.fg("muted", s);
	const dim = (s: string) => theme.fg("dim", s);
	const bold = (s: string) => theme.bold(s);
	const loaded = renderLoadedLines(stats, theme);

	if (width < 24) return [paint(`Pi v${VERSION}`)];

	const model = formatModelLabel(meta.model);
	const effort = formatThinkingLabel(meta.thinkingLevel ?? "off");
	const cwd = formatCwd(meta.cwd ?? "");

	const innerWidth = width - 2;
	const { leftWidth, rightWidth, useRight } = headerColumnWidths(innerWidth);

	// Left column: title -> mascot -> model · effort [+ AGENTS flag] -> cwd [-> slogan]; right column: Getting started + Loaded.
	// Keep left-column lines at natural width and center by actual `leftWidth` during layout to avoid premature truncation.
	const modelLine =
		muted(`${model} · ${effort} effort`) + (meta.agentsFlag ? paint(`  ${meta.agentsFlag}`) : "");
	const sloganText = meta.slogan?.trim() ? meta.slogan.trim() : "";
	const leftLines = [
		bold("pi-cc"),
		...renderMascotLines({ accent: paint, muted }, frame),
		modelLine,
		dim(cwd),
		...(sloganText
			? [theme.fg(meta.sloganColor ?? "accent", truncateToWidth(sloganText, leftWidth, "…"))]
			: []),
	];
	const divider = paint("─".repeat(Math.max(8, Math.min(rightWidth || 16, 16))));
	const rightLines = [
		paint(bold("Getting started")),
		muted(pickStartupTip()),
		divider,
		paint(bold("Loaded")),
		loaded.counts,
		loaded.aggregate,
		dim("/loaded for details"),
	];

	const lines = [borderLine("╭", `${paint("pi")} v${VERSION}`, "╮", width, paint)];
	if (!useRight) {
		// Single column: left-column content fills inner width (`center` is ANSI-aware to preserve mascot colors).
		for (const line of leftLines) lines.push(boxedLine(center(line, innerWidth), width, paint));
		lines.push(boxedLine(center(`Loaded: ${stripAnsi(loaded.counts)}`, innerWidth), width, paint));
		if (loaded.aggregate)
			lines.push(boxedLine(center(stripAnsi(loaded.aggregate), innerWidth), width, paint));
	} else {
		const rowCount = Math.max(leftLines.length, rightLines.length);
		for (let i = 0; i < rowCount; i++) {
			const content = twoColumn(
				center(leftLines[i] ?? "", leftWidth),
				rightLines[i] ?? "",
				leftWidth,
				rightWidth,
				paint,
			);
			lines.push(boxedLine(content, width, paint));
		}
	}
	lines.push(borderLine("╰", "", "╯", width, paint));
	return lines.map((line) => truncateToWidth(line, width, ""));
}

/** Cached stats for current session (`undefined` while scanning), keyed with its cwd so directory changes invalidate it. */
let cachedStats: LoadedStats | undefined;
let cachedStatsCwd: string | undefined;

function safeHasCommand(pi: unknown, name: string): boolean {
	try {
		const commands = (pi as { getCommands?: () => Array<{ name?: string }> }).getCommands?.();
		return Array.isArray(commands) && commands.some((c) => c?.name === name);
	} catch {
		return false;
	}
}

/** Current thinking level; falls back to `off` if unavailable. */
function safeThinkingLevel(pi: unknown): string {
	try {
		const level = (pi as { getThinkingLevel?: () => string }).getThinkingLevel?.();
		return typeof level === "string" && level ? level : "off";
	} catch {
		return "off";
	}
}

/** Start resource scan (cached per cwd); requests redraw after resolving. */
function ensureStats(pi: unknown, cwd: string, requestRender: () => void): void {
	if (cachedStats && cachedStatsCwd === cwd) {
		requestRender();
		return;
	}
	cachedStats = undefined;
	cachedStatsCwd = cwd;
	collectLoadedStats(cwd, resolveAgentDir(), safeHasCommand(pi, "mcp")).then(
		(stats) => {
			cachedStats = stats;
			cachedStatsCwd = cwd;
			requestRender();
		},
		() => {
			/* Omit loaded counts on failure. */
		},
	);
}

type HeaderComponent = {
	render(width: number): string[];
	invalidate(): void;
	dispose(): void;
};

let activeHeader: HeaderComponent | undefined;

function disposeActiveHeader(): void {
	try {
		activeHeader?.dispose();
	} catch {
		/* ignore */
	}
	activeHeader = undefined;
}

/**
 * Applies startup header per config: on -> custom header; off -> restore built-in header.
 * Exported for `/ccstyle` panel to re-apply live when toggling.
 */
export function applyStartupHeader(ctx: any, pi?: unknown): void {
	if (!ctx?.hasUI || typeof ctx.ui?.setHeader !== "function") return;
	// Do not touch the slot when disabled so other extensions' headers aren't cleared; restoring native uses `clearStartupHeader`.
	if (!config.showStartupHeader) return;
	const skipAnimation =
		!config.startupAnimation || config.reduceAnimations || headerAnimatedThisProcess();
	const anim = headerAnimState();
	if (skipAnimation) {
		// Animation off or already played: jump to final frame without starting timer.
		anim.frame = MASCOT_LAST_FRAME;
		anim.done = true;
		markHeaderAnimated();
	} else {
		ensureHeaderAnimTick();
	}
	disposeActiveHeader();
	ctx.ui.setHeader((tui: any, _theme: unknown) => {
		const requestRender = () => {
			try {
				tui?.requestRender?.();
			} catch {
				/* ignore */
			}
		};
		try {
			ensureStats(pi, ctx.cwd, requestRender);
		} catch {
			/* ignore stale ctx */
		}
		// Register redraw sink: shared timer repaints all live instances each frame; `render` reads shared frame to continue seamlessly.
		anim.sinks.add(requestRender);
		const component: HeaderComponent = {
			render(width: number): string[] {
				// Read theme on each render to follow `/settings -> Theme` switches; fall back to empty meta if ctx getters are stale.
				const theme = ctx.ui.theme;
				let meta: HeaderMeta = {};
				try {
					const cwdStr = typeof ctx.cwd === "string" ? ctx.cwd : "";
					meta = {
						model: ctx.model ?? null,
						thinkingLevel: safeThinkingLevel(pi),
						cwd: cwdStr,
						agentsFlag: resolveAgentsFlag(cwdStr, resolveAgentDir()),
						slogan: config.startupSlogan,
						sloganColor: config.startupSloganColor,
					};
				} catch {
					/* ignore stale ctx */
				}
				return renderHeaderLines(width, theme, anim.frame, cachedStats, meta);
			},
			invalidate() {},
			dispose() {
				anim.sinks.delete(requestRender);
			},
		};
		activeHeader = component;
		return component;
	});
}
/** Install startup header per config (static early header for `init` flash window; animated version is `applyStartupHeader` above). */
function headerFactoryStatic(): (
	tui: unknown,
	theme: any,
) => {
	render(width: number): string[];
	invalidate(): void;
} {
	return (_tui: unknown, theme: any) => ({
		render(width: number): string[] {
			return renderHeaderLines(width, theme);
		},
		invalidate() {},
	});
}

type EarlyHeaderPatch = {
	active: boolean;
	original: (...args: any[]) => unknown;
	installed: (...args: any[]) => unknown;
};

type HeaderContainerSwap = {
	original: (child: any) => unknown;
	installed: (child: any) => unknown;
};

/**
 * Pi renders the built-in startup header before `session_start`: `init()` creates the header and
 * calls `requestRender` before awaiting tool checks and loading extensions, so extensions normally
 * can't swap the header until `session_start`, causing a brief flash of the native header.
 * Here we patch `init` to swap in the ccstyle header the instant the native header enters the container,
 * so even the first paint is ours. Checks `child === mode.builtInHeader` (no class-name dependency);
 * leaves the slot untouched when disabled to preserve the native header.
 */
export function installEarlyStartupHeader(): void {
	const prototype = (InteractiveMode as any)?.prototype;
	if (!prototype || typeof prototype.init !== "function") return;
	const previous = patchRegistry.get<EarlyHeaderPatch>(EARLY_STARTUP_HEADER_PATCH);
	if (previous) previous.active = false;
	const original =
		previous && prototype.init === previous.installed ? previous.original : prototype.init;
	const patch: EarlyHeaderPatch = {
		active: true,
		original,
		installed: async function (this: any, ...args: any[]) {
			// Capture Pi's injected KeybindingsManager here so header and tool-card hints match user bindings.
			setInjectedKeybindings(this?.keybindings);
			installHeaderContainerSwap(this, patch);
			return original.apply(this, args);
		},
	};
	prototype.init = patch.installed;
	patchRegistry.install(EARLY_STARTUP_HEADER_PATCH, patch);
}

/** Wrap `headerContainer.addChild` only once; take over prior wrapper by ownership after `/reload`. */
function installHeaderContainerSwap(mode: any, patch: EarlyHeaderPatch): void {
	const container = mode?.headerContainer;
	if (!container || typeof container.addChild !== "function") return;
	const previous = container[EARLY_STARTUP_HEADER_SWAP_KEY] as HeaderContainerSwap | undefined;
	const original =
		previous && container.addChild === previous.installed
			? previous.original
			: container.addChild.bind(container);
	const installed = (child: any) => {
		const result = original(child);
		if (!patch.active || !config.showStartupHeader || child !== mode.builtInHeader) return result;
		if (typeof mode.setExtensionHeader !== "function") return result;
		try {
			mode.setExtensionHeader(headerFactoryStatic());
		} catch {
			// Fall back to the native header on swap failure without blocking startup.
		}
		return result;
	};
	container.addChild = installed;
	container[EARLY_STARTUP_HEADER_SWAP_KEY] = { original, installed };
}

/** Restore the built-in header when the user disables this extension's startup header in `/ccstyle`. */
export function clearStartupHeader(ctx: any): void {
	if (!ctx?.hasUI || typeof ctx.ui?.setHeader !== "function") return;
	ctx.ui.setHeader(undefined);
}

const quietStartupFile = createQuietStartupFile();

export default function piStartupHeader(pi: ExtensionAPI) {
	pi.on("session_start", async (_event, ctx) => {
		// `quietStartup` is one-way ensure only (writes Pi config when enabled); disabling writes explicitly via panel to avoid wiping user edits.
		if (config.showStartupHeader && config.quietStartup) {
			try {
				quietStartupFile.write(true);
			} catch {
				/* best effort */
			}
		}
		applyStartupHeader(ctx, pi);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		if (!ctx.hasUI) return;

		disposeActiveHeader();
		ctx.ui.setHeader(undefined);
	});
}
