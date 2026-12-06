import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import type { CompactThinkingConfig } from "../feature/thinking/compact.ts";

export type CompactStyleMode = "on" | "compact" | "off";

export type DiffViewMode = "auto" | "split" | "unified";
export type DiffPaletteMode = "theme" | "claude";
export type DiffIndicatorMode = "bars" | "classic" | "none";
/** Edit collapsed line count: fixed line count, or auto to decide full vs summary by diff size. */
export type EditDiffCollapsedLines = number | "auto";
/** Collapsed preview line count: fixed line count, or auto (up to 3 for pure add/remove, 5 for mixed). */
export type DiffCollapsedPreviewLines = number | "auto";

export const COLLAPSED_PREVIEW_PURE_LINES = 3;
export const COLLAPSED_PREVIEW_MIXED_LINES = 5;
export type ScrollButtonMode = "dock" | "native";

export interface ToolDisplayConfig {
	diffViewMode: DiffViewMode;
	diffIndicatorMode: DiffIndicatorMode;
	diffPalette: DiffPaletteMode;
	diffSplitMinWidth: number;
	/** Edit-only collapsed body lines. 0 = change counts and an expand hint. */
	editDiffCollapsedLines: EditDiffCollapsedLines;
	/** Write-only collapsed body lines. 0 = summary line plus `diffCollapsedPreviewLines`. */
	writeDiffCollapsedLines: number;
	/** Collapsed preview lines; auto = up to 3 for pure add/remove, up to 5 for mixed, 0 = summary only. */
	diffCollapsedPreviewLines: DiffCollapsedPreviewLines;
	diffWordWrap: boolean;
	expandedPreviewMaxLines: number;
}

export const DEFAULT_TOOL_DISPLAY_CONFIG: ToolDisplayConfig = {
	diffViewMode: "auto",
	diffIndicatorMode: "bars",
	diffPalette: "theme",
	diffSplitMinWidth: 120,
	/**
	 * Auto: small diffs render in full, large diffs collapse to a one-line summary.
	 * A number caps the collapsed body at that many lines (0 = summary only).
	 */
	editDiffCollapsedLines: "auto",
	/**
	 * Write create/overwrite collapsed body.
	 * 0 = change summary + expand hint, followed by the shared collapsed preview.
	 */
	writeDiffCollapsedLines: 0,
	/**
	 * Auto: up to 3 preview lines for a pure add/remove block, up to 5 when
	 * the block has both removals and additions. 0 = summary only.
	 */
	diffCollapsedPreviewLines: "auto",
	diffWordWrap: true,
	/**
	 * Expanded TaskList body cap. Tool Input/Output and diffs use their own settings;
	 * an expanded diff always renders every line.
	 */
	expandedPreviewMaxLines: 40,
};

export type Config = {
	mode: CompactStyleMode;
	excludeRenderers: string[];
	diffViewMode: DiffViewMode;
	diffIndicatorMode: DiffIndicatorMode;
	diffPalette: DiffPaletteMode;
	diffSplitMinWidth: number;
	editDiffCollapsedLines: EditDiffCollapsedLines;
	writeDiffCollapsedLines: number;
	diffCollapsedPreviewLines: DiffCollapsedPreviewLines;
	diffWordWrap: boolean;
	expandedPreviewMaxLines: number;
	expandedInputMaxLines: number;
	expandedOutputMaxLines: number;
	toolLabelClip: number;
	useSummaryTitlesAsThinkingTitle: boolean;
	previewLines: number;
	/** Collapsed preview lines after thinking completes; null = follow previewLines (legacy behavior). */
	completedPreviewLines: number | null;
	animationIntervalMs: number;
	/** Intermediate expanded tail window lines; expand once more for full text. */
	thinkingExpandedMaxLines: number;
	/** true = document mode (2-line collapsed + full expanded); false = legacy raw preview. */
	thinkingLiveSummary: boolean;
	/** Body lines kept in document mode when collapsed. */
	thinkingSummaryLimit: number;
	/** Max tail lines kept in document mode when expanded; 0 = always show full text. */
	thinkingDocumentMaxLines: number;
	/** Kept for backward compatibility; document mode always shows the full raw text. */
	showRawThinking: boolean;
	showStartupHeader: boolean;
	startupAnimation: boolean;
	/**
	 * Master animation switch (terminal equivalent of prefers-reduced-motion, aligned with
	 * Crush `reduce_animations` / opencode `tui.animations`):
	 * - `true` (default): run mascot startup animation, spinner shimmer, compaction progress bar, etc.
	 * - `false`: collapse to static frames/text — for vestibular-sensitive users, slow SSH links,
	 *   or avoiding CPU spend on animations.
	 * Can also be overridden via `CCSTYLE_REDUCE_ANIMATIONS=1` (same pattern as Crush).
	 */
	reduceAnimations: boolean;
	/** Startup header slogan (empty string disables); uses its own theme color independent of logo/accent text. */
	startupSlogan: string;
	startupSloganColor: ThemeColor;
	quietStartup: boolean;
	scrollStepLines: number;
	/** Ring terminal bell (BEL) when a turn completes after more than N seconds; 0 disables. */
	completionBellAfterSec: number;
	/** Toggle for bash running/settled tail preview. */
	liveToolPreview: boolean;
	/** Line count for bash tail preview. */
	liveToolPreviewLines: number;
	/**
	 * Streaming assistant render coalesce interval (ms): only coalesces intermediate
	 * `message_update` frames; the final frame always renders immediately.
	 * 0 disables (redraws every token, significantly higher CPU usage).
	 */
	streamThrottleMs: number;
	/** Fullscreen: pin a user message's first body line at the top edge once scrolled past, until the next prompt. */
	stickyUserMessage: boolean;
	/** Fullscreen scroll-to-bottom button: extension dock row or Pi native floating overlay (same label). */
	scrollButtonMode: ScrollButtonMode;
	/** Fullscreen selection copy strips tree guides, code-box borders, and expand hints, keeping body text only. */
	cleanCopy: boolean;
	enableSessionReference: boolean;
	enableSubagentAutocomplete: boolean;
	enableContextCommand: boolean;
	enableAgentSummary: boolean;
	enableWorkingMessage: boolean;
	enableAliases: boolean;
	enableImagePaster: boolean;
	enablePathHyperlinks: boolean;
	enableClipboardPaste: boolean;
	enableEscSteer: boolean;
	enableDoubleEscClear: boolean;
	/** Compaction status-line progress bar + show compacted size in compaction card header. */
	enableCompactionProgress: boolean;
	/** Markdown transforms: Mermaid dialect rendering, circled digits to ASCII parens. Disable to yield to other extensions. */
	enableMarkdownEnhance: boolean;
	/** Full-table copy button for assistant body tables in fullscreen mode; off by default. */
	enableTableCopy: boolean;
	/** Input box `❯ ` prefix (occupies 2 left columns; color follows thinking/bash mode). */
	enableEditorPrefix: boolean;
};

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
export const CONFIG_PATH = join(AGENT_DIR, "pi-cc-extensions.json");
const LEGACY_CONFIG_PATH = join(AGENT_DIR, "claude-code-style.json");

export const DIFF_VIEW_MODES: DiffViewMode[] = ["auto", "split", "unified"];
export const DIFF_INDICATOR_MODES: DiffIndicatorMode[] = ["bars", "classic", "none"];
export const DIFF_PALETTE_MODES: DiffPaletteMode[] = ["theme", "claude"];
/** Candidate theme slots for the standalone slogan color via theme.fg. */
export const STARTUP_SLOGAN_COLORS: ThemeColor[] = [
	"accent",
	"success",
	"warning",
	"error",
	"text",
	"muted",
];
/** Max slogan length (from pi-cc-header MAX_SLOGAN_LENGTH). */
export const MAX_STARTUP_SLOGAN_LENGTH = 250;
export const SCROLL_BUTTON_MODES: ScrollButtonMode[] = ["dock", "native"];
export const DIFF_SPLIT_MIN_WIDTH_VALUES = ["80", "100", "120", "140", "160", "180"];
export const DIFF_COLLAPSED_LINES_VALUES = ["auto", "0", "12", "24", "36", "48", "80", "120"];
/** Write collapsed presets. 0 = stats only (`+N -0` + expand hint). */
export const WRITE_DIFF_COLLAPSED_LINES_VALUES = ["0", "4", "8", "12", "24", "36"];
/** Presets for expanded body height — keep low options first so cycling stays TUI-friendly. */
export const EXPANDED_PREVIEW_MAX_LINES_VALUES = ["40", "60", "80", "120", "200", "500", "2000"];
/** Presets for visible Input lines in an expanded tool card. */
export const EXPANDED_INPUT_MAX_LINES_VALUES = ["5", "10", "20", "40", "80"];
/** Presets for visible Output lines in an expanded tool card. */
export const EXPANDED_OUTPUT_MAX_LINES_VALUES = ["10", "20", "40", "80", "120"];
/** Collapsed character limit for path/command inputs in tool summaries; 0 = fit available width only. */
export const TOOL_LABEL_CLIP_VALUES = ["0", "40", "60", "80", "100", "120", "160"];
export const THINKING_PREVIEW_LINES_VALUES = ["0", "1", "3", "5", "10"];
export const THINKING_EXPANDED_MAX_LINES_VALUES = ["40", "100", "200", "500", "2000"];
/** Presets for completed thinking preview; follow = follow previewLines. */
export const COMPLETED_THINKING_PREVIEW_LINES_VALUES = ["follow", ...THINKING_PREVIEW_LINES_VALUES];
export const THINKING_ANIMATION_INTERVAL_VALUES = ["40", "60", "90", "120", "180"];
export const THINKING_SUMMARY_LIMIT_VALUES = ["0", "1", "2", "3", "5"];
/** Presets for document-mode expanded tail window; 0 = always show full text. */
export const THINKING_DOCUMENT_MAX_LINES_VALUES = ["0", "200", "500", "1000", "2000", "4000"];
/** Presets for fullscreen mouse-wheel scroll step lines. */
export const SCROLL_STEP_LINES_VALUES = ["1", "2", "3", "5", "10"];
/** Presets for completion bell threshold (seconds); 0 disables. */
export const COMPLETION_BELL_AFTER_SEC_VALUES = ["0", "10", "30", "60", "120"];
/** Presets for bash live tail preview lines. */
export const LIVE_TOOL_PREVIEW_LINES_VALUES = ["3", "5", "8", "12"];
/** Presets for streaming render coalesce interval; 0 = redraw on every token. */
export const STREAM_THROTTLE_MS_VALUES = ["0", "50", "100", "150", "250"];
/** Tools commonly toggled in excludeRenderers via the settings panel. */
export const EXCLUDE_RENDERER_CANDIDATES = [
	"agent",
	"bash",
	"powershell",
	"read",
	"edit",
	"write",
	"grep",
	"find",
	"ls",
	"webfetch",
	"wait",
];

/**
 * Hidden config keys (legacy values still read and active, omitted from panel/docs and hidden from new users).
 * Follows the Terraform/GitLab deprecation pattern: frozen behavior, compatible config, normalize removable in 2.x.
 * Fully removed keys (startupSlogan/startupSloganColor/scrollButtonMode) are not listed — already removed from Config.
 */
export const DEPRECATED_CONFIG_KEYS = new Set<keyof Config>([
	// Fine-grained diff tuning — defaults are already sensible, over-granular
	"diffPalette",
	"diffSplitMinWidth",
	"writeDiffCollapsedLines",
	"diffCollapsedPreviewLines",
	"diffWordWrap",
	// Expanded card line caps — adaptive behavior is sufficient
	"expandedPreviewMaxLines",
	"expandedInputMaxLines",
	"expandedOutputMaxLines",
	"toolLabelClip",
	// Fine-grained thinking tuning
	"useSummaryTitlesAsThinkingTitle",
	"previewLines",
	"completedPreviewLines",
	"animationIntervalMs",
	"thinkingExpandedMaxLines",
	"thinkingSummaryLimit",
	"thinkingDocumentMaxLines",
	// UI micro-options — defaults are already optimal
	"liveToolPreviewLines",
	"streamThrottleMs",
	"cleanCopy",
	"startupAnimation",
	"quietStartup",
	// Feature toggles — "better when true", should not be disabled
	"enableSessionReference",
	"enableSubagentAutocomplete",
	"enableContextCommand",
	"enableAgentSummary",
	"enableWorkingMessage",
	"enableAliases",
	"enableImagePaster",
	"enableClipboardPaste",
	"enableEscSteer",
	"enableDoubleEscClear",
	"enableCompactionProgress",
	"enableMarkdownEnhance",
	"enableEditorPrefix",
	"enableTableCopy",
]);

export const DEFAULT_CONFIG: Config = {
	mode: "on",
	excludeRenderers: [],
	diffViewMode: DEFAULT_TOOL_DISPLAY_CONFIG.diffViewMode,
	diffIndicatorMode: DEFAULT_TOOL_DISPLAY_CONFIG.diffIndicatorMode,
	diffPalette: "theme",
	diffSplitMinWidth: DEFAULT_TOOL_DISPLAY_CONFIG.diffSplitMinWidth,
	editDiffCollapsedLines: DEFAULT_TOOL_DISPLAY_CONFIG.editDiffCollapsedLines,
	writeDiffCollapsedLines: DEFAULT_TOOL_DISPLAY_CONFIG.writeDiffCollapsedLines,
	diffCollapsedPreviewLines: DEFAULT_TOOL_DISPLAY_CONFIG.diffCollapsedPreviewLines,
	diffWordWrap: DEFAULT_TOOL_DISPLAY_CONFIG.diffWordWrap,
	expandedPreviewMaxLines: DEFAULT_TOOL_DISPLAY_CONFIG.expandedPreviewMaxLines,
	expandedInputMaxLines: 5,
	expandedOutputMaxLines: 10,
	toolLabelClip: 0,
	useSummaryTitlesAsThinkingTitle: true,
	previewLines: 3,
	completedPreviewLines: null,
	animationIntervalMs: 90,
	thinkingExpandedMaxLines: 200,
	thinkingLiveSummary: true,
	thinkingSummaryLimit: 0,
	thinkingDocumentMaxLines: 0,
	showRawThinking: false,
	showStartupHeader: true,
	startupAnimation: true,
	reduceAnimations: false,
	startupSlogan: "",
	startupSloganColor: "accent",
	quietStartup: true,
	scrollStepLines: 3,
	completionBellAfterSec: 0,
	liveToolPreview: true,
	liveToolPreviewLines: 5,
	/** ~10fps: responsive enough while cutting per-token full Markdown rebuilds by an order of magnitude. */
	streamThrottleMs: 100,
	stickyUserMessage: true,
	scrollButtonMode: "dock",
	cleanCopy: true,
	enableSessionReference: true,
	enableSubagentAutocomplete: true,
	enableContextCommand: true,
	enableAgentSummary: true,
	enableWorkingMessage: true,
	enableAliases: true,
	enableImagePaster: true,
	enablePathHyperlinks: false,
	enableClipboardPaste: true,
	enableEscSteer: true,
	enableDoubleEscClear: true,
	enableCompactionProgress: true,
	enableMarkdownEnhance: true,
	enableTableCopy: false,
	enableEditorPrefix: true,
};

function pickEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
	return typeof value === "string" && (allowed as readonly string[]).includes(value)
		? (value as T)
		: fallback;
}

export function pickPositiveInt(value: unknown, fallback: number, min = 1, max = 100_000): number {
	const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, Math.floor(n)));
}

/** Edit collapsed line count: pass through `auto`, otherwise clamp integer to 0..500. */
export function pickEditDiffCollapsedLines(
	value: unknown,
	fallback: EditDiffCollapsedLines = DEFAULT_CONFIG.editDiffCollapsedLines,
): EditDiffCollapsedLines {
	if (value === "auto") return "auto";
	const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
	if (!Number.isFinite(n)) return fallback;
	return Math.min(500, Math.max(0, Math.floor(n)));
}

/** Collapsed preview lines: pass through `auto`, otherwise clamp integer to 0..20. */
export function pickDiffCollapsedPreviewLines(
	value: unknown,
	fallback: DiffCollapsedPreviewLines = DEFAULT_CONFIG.diffCollapsedPreviewLines,
): DiffCollapsedPreviewLines {
	if (value === "auto") return "auto";
	const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
	if (!Number.isFinite(n)) return fallback;
	return Math.min(20, Math.max(0, Math.floor(n)));
}

/** toolLabelClip: 0 means fit available width, otherwise clamp to 8..500. */
export function pickToolLabelClip(value: unknown): number {
	const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
	return n === 0 ? 0 : pickPositiveInt(value, DEFAULT_CONFIG.toolLabelClip, 8, 500);
}

export function pickPositiveNumber(value: unknown, fallback: number, min = 1): number {
	const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
	return Number.isFinite(n) ? Math.max(min, n) : fallback;
}

/** Completed thinking preview lines. null (missing/empty/invalid) = follow previewLines (legacy behavior). */
export function pickCompletedPreviewLines(value: unknown): number | null {
	if (value === undefined || value === null || value === "") return null;
	const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
	return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : null;
}

function normalizeCurrency(value: unknown): string {
	return typeof value === "string" && /^[A-Za-z]{3}$/.test(value.trim())
		? value.trim().toUpperCase()
		: "USD";
}

/** Missing, empty, or non-positive values mean no currency conversion. */
function normalizeFooterCurrencyRate(value: unknown): number | null {
	if (value === undefined || value === null || value === "") return null;
	const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
	return Number.isFinite(n) && n > 0 ? n : null;
}

export function normalizeConfig(input: unknown): Config {
	const source = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
	const mode = pickEnum(source.mode, ["on", "compact", "off"], DEFAULT_CONFIG.mode);
	const excludeRenderers = Array.isArray(source.excludeRenderers)
		? [
				...new Set(
					source.excludeRenderers.filter(
						(name): name is string => typeof name === "string" && name.length > 0,
					),
				),
			]
		: [];
	return {
		mode,
		excludeRenderers,
		diffViewMode: pickEnum(source.diffViewMode, DIFF_VIEW_MODES, DEFAULT_CONFIG.diffViewMode),
		diffIndicatorMode: pickEnum(
			source.diffIndicatorMode,
			DIFF_INDICATOR_MODES,
			DEFAULT_CONFIG.diffIndicatorMode,
		),
		diffPalette: pickEnum(source.diffPalette, DIFF_PALETTE_MODES, DEFAULT_CONFIG.diffPalette),
		diffSplitMinWidth: pickPositiveInt(
			source.diffSplitMinWidth,
			DEFAULT_CONFIG.diffSplitMinWidth,
			40,
			300,
		),
		editDiffCollapsedLines: pickEditDiffCollapsedLines(
			source.editDiffCollapsedLines,
			DEFAULT_CONFIG.editDiffCollapsedLines,
		),
		writeDiffCollapsedLines: pickPositiveInt(
			source.writeDiffCollapsedLines,
			DEFAULT_CONFIG.writeDiffCollapsedLines,
			0,
			500,
		),
		diffCollapsedPreviewLines: pickDiffCollapsedPreviewLines(
			source.diffCollapsedPreviewLines,
			DEFAULT_CONFIG.diffCollapsedPreviewLines,
		),
		diffWordWrap: source.diffWordWrap !== false,
		expandedPreviewMaxLines: pickPositiveInt(
			source.expandedPreviewMaxLines,
			DEFAULT_CONFIG.expandedPreviewMaxLines,
			10,
			50_000,
		),
		expandedInputMaxLines: pickPositiveInt(
			source.expandedInputMaxLines,
			DEFAULT_CONFIG.expandedInputMaxLines,
			1,
			5_000,
		),
		expandedOutputMaxLines: pickPositiveInt(
			source.expandedOutputMaxLines,
			DEFAULT_CONFIG.expandedOutputMaxLines,
			1,
			5_000,
		),
		toolLabelClip: pickToolLabelClip(
			source.toolLabelClip ?? source.inputClip, // legacy config key fallback
		),
		useSummaryTitlesAsThinkingTitle: source.useSummaryTitlesAsThinkingTitle !== false,
		previewLines: pickPositiveInt(
			source.previewLines,
			DEFAULT_CONFIG.previewLines,
			0,
			Number.MAX_SAFE_INTEGER,
		),
		completedPreviewLines: pickCompletedPreviewLines(source.completedPreviewLines),
		animationIntervalMs: pickPositiveNumber(
			source.animationIntervalMs,
			DEFAULT_CONFIG.animationIntervalMs,
		),
		thinkingExpandedMaxLines: pickPositiveInt(
			source.thinkingExpandedMaxLines,
			DEFAULT_CONFIG.thinkingExpandedMaxLines,
			10,
			50_000,
		),
		thinkingLiveSummary: source.thinkingLiveSummary !== false,
		thinkingSummaryLimit: pickPositiveInt(
			source.thinkingSummaryLimit,
			DEFAULT_CONFIG.thinkingSummaryLimit,
			0,
			50,
		),
		thinkingDocumentMaxLines: pickPositiveInt(
			source.thinkingDocumentMaxLines,
			DEFAULT_CONFIG.thinkingDocumentMaxLines,
			0,
			50_000,
		),
		showRawThinking: source.showRawThinking === true,
		showStartupHeader: source.showStartupHeader !== false,
		startupAnimation: source.startupAnimation !== false,
		// reduceAnimations: explicit config takes precedence; otherwise read CCSTYLE_REDUCE_ANIMATIONS env.
		reduceAnimations:
			source.reduceAnimations === true ||
			(source.reduceAnimations !== false &&
				/^(1|true|yes)$/i.test(process.env.CCSTYLE_REDUCE_ANIMATIONS ?? "")),
		startupSlogan:
			typeof source.startupSlogan === "string"
				? source.startupSlogan.slice(0, MAX_STARTUP_SLOGAN_LENGTH)
				: "",
		startupSloganColor: pickEnum(
			source.startupSloganColor,
			STARTUP_SLOGAN_COLORS,
			DEFAULT_CONFIG.startupSloganColor,
		),
		quietStartup: source.quietStartup !== false,
		scrollStepLines: pickPositiveInt(source.scrollStepLines, DEFAULT_CONFIG.scrollStepLines, 1, 50),
		completionBellAfterSec: pickPositiveInt(
			source.completionBellAfterSec,
			DEFAULT_CONFIG.completionBellAfterSec,
			0,
			3600,
		),
		liveToolPreview: source.liveToolPreview !== false,
		liveToolPreviewLines: pickPositiveInt(
			source.liveToolPreviewLines,
			DEFAULT_CONFIG.liveToolPreviewLines,
			1,
			50,
		),
		streamThrottleMs: pickPositiveInt(
			source.streamThrottleMs,
			DEFAULT_CONFIG.streamThrottleMs,
			0,
			1_000,
		),
		stickyUserMessage: source.stickyUserMessage !== false,
		scrollButtonMode: pickEnum(
			source.scrollButtonMode,
			SCROLL_BUTTON_MODES,
			DEFAULT_CONFIG.scrollButtonMode,
		),
		cleanCopy: source.cleanCopy !== false,
		enableSessionReference: source.enableSessionReference !== false,
		enableSubagentAutocomplete: source.enableSubagentAutocomplete !== false,
		enableContextCommand: source.enableContextCommand !== false,
		enableAgentSummary: source.enableAgentSummary !== false,
		enableWorkingMessage: source.enableWorkingMessage !== false,
		enableAliases: source.enableAliases !== false,
		enableImagePaster: source.enableImagePaster !== false,
		enablePathHyperlinks: source.enablePathHyperlinks === true,
		enableClipboardPaste: source.enableClipboardPaste !== false,
		enableEscSteer: source.enableEscSteer !== false,
		enableDoubleEscClear: source.enableDoubleEscClear !== false,
		enableCompactionProgress: source.enableCompactionProgress !== false,
		enableMarkdownEnhance: source.enableMarkdownEnhance !== false,
		enableTableCopy: source.enableTableCopy === true,
		enableEditorPrefix: (source.enableEditorPrefix ?? source.enableInputPrompt) !== false, // legacy config key fallback
	};
}

export function getCompactThinkingConfig(source: Config = config): CompactThinkingConfig {
	return {
		useSummaryTitlesAsThinkingTitle: source.useSummaryTitlesAsThinkingTitle,
		previewLines: source.previewLines,
		completedPreviewLines: source.completedPreviewLines,
		animationIntervalMs: source.animationIntervalMs,
		thinkingExpandedMaxLines: source.thinkingExpandedMaxLines,
		thinkingLiveSummary: source.thinkingLiveSummary,
		thinkingSummaryLimit: source.thinkingSummaryLimit,
		thinkingDocumentMaxLines: source.thinkingDocumentMaxLines,
		showRawThinking: source.showRawThinking,
		reduceAnimations: source.reduceAnimations,
	};
}

export function getToolDisplayConfig(source: Config = config): ToolDisplayConfig {
	return {
		diffViewMode: source.diffViewMode,
		diffIndicatorMode: source.diffIndicatorMode,
		diffPalette: source.diffPalette,
		diffSplitMinWidth: source.diffSplitMinWidth,
		editDiffCollapsedLines: source.editDiffCollapsedLines,
		writeDiffCollapsedLines: source.writeDiffCollapsedLines,
		diffCollapsedPreviewLines: source.diffCollapsedPreviewLines,
		diffWordWrap: source.diffWordWrap,
		expandedPreviewMaxLines: source.expandedPreviewMaxLines,
	};
}

export function formatExcludeRenderers(names: readonly string[]): string {
	return names.length === 0 ? "none" : names.join(", ");
}

/** Case-insensitive match between excludeRenderers and runtime tool names (e.g. candidate "agent" matches pi-subagents "Agent"). */
export function isExcludedRenderer(
	toolName: string,
	excludeRenderers: readonly string[] = config.excludeRenderers,
): boolean {
	const key = toolName.toLowerCase();
	return excludeRenderers.some((name) => name.toLowerCase() === key);
}

/** Deduplicate case-insensitive matches before writing id to avoid agent/Agent coexisting. */
export function withExcludeRendererToggle(
	excludeRenderers: readonly string[],
	id: string,
	exclude: boolean,
): string[] {
	const key = id.toLowerCase();
	const next = excludeRenderers.filter((name) => name.toLowerCase() !== key);
	if (exclude) next.push(id);
	return [...new Set(next)].sort((a, b) => a.localeCompare(b));
}

/** Panel candidates: case-insensitive merge of built-in candidates and user list, keeping first-seen casing (candidates first, e.g. agent). */
export function mergeExcludeRendererCandidates(
	names: readonly string[],
	candidates: readonly string[] = EXCLUDE_RENDERER_CANDIDATES,
): string[] {
	const seen = new Set<string>();
	const merged: string[] = [];
	for (const name of [...candidates, ...names]) {
		const key = name.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		merged.push(name);
	}
	return merged.sort((a, b) => a.localeCompare(b));
}

/**
 * formatConfigStatus: list only visible Essentials + Advanced keys — entries in
 * DEPRECATED_CONFIG_KEYS still apply when read, but are omitted here (collapses diag output from ~60 to 16 keys).
 */
export function formatConfigStatus(source: Config = config): string {
	return [
		// Essentials
		`mode=${source.mode}`,
		`stickyUserMessage=${source.stickyUserMessage ? "on" : "off"}`,
		`scrollStep=${source.scrollStepLines}`,
		`livePreview=${source.liveToolPreview ? `${source.liveToolPreviewLines} lines` : "off"}`,
		`startupHeader=${source.showStartupHeader ? "on" : "off"}`,
		`diffView=${source.diffViewMode}`,
		`diffIndicator=${source.diffIndicatorMode}`,
		`thinkingLive=${source.thinkingLiveSummary ? "on" : "off"}`,
		`pathLinks=${source.enablePathHyperlinks ? "on" : "off"}`,
		// Advanced (remaining visible keys)
		`exclude=[${source.excludeRenderers.join(", ") || "none"}]`,
		`editCollapsed=${source.editDiffCollapsedLines}`,
		`bellAfter=${source.completionBellAfterSec}s`,
		`thinkingRaw=${source.showRawThinking ? "on" : "off"}`,
		// Runtime state (not a config key, but useful to inspect)
		`reduceAnimations=${source.reduceAnimations ? "on" : "off"}`,
	].join(" · ");
}

/** Singleton active config in-process. Read via `config.xxx`; writes must go through `updateConfig`. */
export const config: Config = loadConfig();

/** Reason for the latest load failure (missing file excluded); shown once as a startup toast and cleared on read. */
let lastConfigLoadError: string | null = null;

/** Return and clear any load error; returns null if none. */
export function consumeConfigLoadError(): string | null {
	const error = lastConfigLoadError;
	lastConfigLoadError = null;
	return error;
}

function loadConfig(): Config {
	try {
		const fromLegacy = !existsSync(CONFIG_PATH) && existsSync(LEGACY_CONFIG_PATH);
		const rawPath = existsSync(CONFIG_PATH) ? CONFIG_PATH : fromLegacy ? LEGACY_CONFIG_PATH : null;
		if (!rawPath) return normalizeConfig({});
		try {
			const source = JSON.parse(readFileSync(rawPath, "utf8")) as Record<string, unknown>;
			const next = normalizeConfig(source);
			if (fromLegacy) {
				try {
					writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2));
					rmSync(LEGACY_CONFIG_PATH, { force: true });
				} catch {
					// Keep using the loaded legacy config and leave the legacy file if writing to the new path fails.
				}
			}
			return next;
		} catch (error) {
			const name = rawPath.split("/").pop() ?? rawPath;
			lastConfigLoadError = `Failed to parse ${name}; using default config: ${error instanceof Error ? error.message : String(error)}`;
			return { ...DEFAULT_CONFIG };
		}
	} catch {
		// Ignore bad config and fall back to defaults.
	}
	return { ...DEFAULT_CONFIG };
}

export function saveConfig() {
	// Atomic write: write tmp then rename so a crash never leaves a half-written config file (from pi-tool-display).
	const text = JSON.stringify(config, null, 2);
	const tmp = `${CONFIG_PATH}.${process.pid}.tmp`;
	try {
		writeFileSync(tmp, text);
		renameSync(tmp, CONFIG_PATH);
	} catch {
		try {
			writeFileSync(CONFIG_PATH, text);
		} catch {
			// best effort: read path already falls back on corruption; do not throw here.
		}
	}
}

/** Single entry point for runtime config writes: merge + normalize + persist. */
export function updateConfig(partial: Partial<Config>): void {
	Object.assign(config, normalizeConfig({ ...config, ...partial }));
	saveConfig();
}

/** Replace the entire config (used by default export's configOverride path; mutates in-place without persisting). */
export function setConfig(next: Config): void {
	Object.assign(config, next);
}
