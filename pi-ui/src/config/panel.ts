/**
 * /ccstyle settings panel UI.
 *
 * Rendering side effects (applyStyleMode / refreshCurrentTranscript) are injected
 * by renderer via CcstylePanelHooks to avoid a config -> renderer circular dependency.
 */
import { getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey, SettingsList, truncateToWidth } from "@earendil-works/pi-tui";
import type { CompactThinkingController } from "../feature/thinking/compact.ts";
import { applyPromptEditor, clearPromptEditor } from "../feature/shell/prompt-editor.ts";
import { createQuietStartupFile } from "../feature/shell/quiet-startup.ts";
import { applyStartupHeader, clearStartupHeader } from "../feature/shell/startup-header.ts";
import type { ToolGroupingHooks } from "../renderer/tool/grouping.ts";
import { capitalizeKey, expandShortcutText, selectCancelShortcutText } from "../utils/key-hints.ts";
import { setInjectedKeybindings } from "../utils/keybindings.ts";
import {
	COMPLETED_THINKING_PREVIEW_LINES_VALUES,
	COMPLETION_BELL_AFTER_SEC_VALUES,
	type CompactStyleMode,
	type Config,
	config,
	DEFAULT_CONFIG,
	DIFF_COLLAPSED_LINES_VALUES,
	DIFF_INDICATOR_MODES,
	DIFF_PALETTE_MODES,
	DIFF_SPLIT_MIN_WIDTH_VALUES,
	DIFF_VIEW_MODES,
	type DiffIndicatorMode,
	type DiffPaletteMode,
	type DiffViewMode,
	EXPANDED_INPUT_MAX_LINES_VALUES,
	EXPANDED_OUTPUT_MAX_LINES_VALUES,
	EXPANDED_PREVIEW_MAX_LINES_VALUES,
	formatExcludeRenderers,
	getCompactThinkingConfig,
	isExcludedRenderer,
	LIVE_TOOL_PREVIEW_LINES_VALUES,
	MAX_STARTUP_SLOGAN_LENGTH,
	mergeExcludeRendererCandidates,
	pickCompletedPreviewLines,
	pickDiffCollapsedPreviewLines,
	pickEditDiffCollapsedLines,
	pickPositiveInt,
	pickPositiveNumber,
	pickToolLabelClip,
	SCROLL_BUTTON_MODES,
	SCROLL_STEP_LINES_VALUES,
	type ScrollButtonMode,
	STARTUP_SLOGAN_COLORS,
	STREAM_THROTTLE_MS_VALUES,
	THINKING_ANIMATION_INTERVAL_VALUES,
	THINKING_DOCUMENT_MAX_LINES_VALUES,
	THINKING_EXPANDED_MAX_LINES_VALUES,
	THINKING_PREVIEW_LINES_VALUES,
	THINKING_SUMMARY_LIMIT_VALUES,
	TOOL_LABEL_CLIP_VALUES,
	updateConfig,
	WRITE_DIFF_COLLAPSED_LINES_VALUES,
	withExcludeRendererToggle,
} from "./config.ts";

/** Rendering side effects injected by renderer; the panel itself does not touch render state. */
export type CcstylePanelHooks = {
	applyStyleMode: (mode: CompactStyleMode, ctx: any, toolGrouping?: ToolGroupingHooks) => void;
	refreshCurrentTranscript: (ctx?: any, toolGrouping?: ToolGroupingHooks) => void;
};

function modeSettingDescription(mode: CompactStyleMode): string {
	if (mode === "compact") {
		return "One summary line per assistant round; edit/write reuse the same Diff preview settings as on.";
	}
	if (mode === "off") {
		return "Pi native tool rendering. Diff options below still apply independently.";
	}
	return "Claude Code style with rich edit/write diffs. Tune diff options below.";
}

function excludeRenderersDescription(names: readonly string[]): string {
	return names.length === 0
		? "No tools excluded. Enter to toggle common tools."
		: `Native renderer for: ${names.join(", ")}. Enter to toggle.`;
}

function diffViewModeDescription(mode: DiffViewMode): string {
	if (mode === "split") return "Force side-by-side diff when width allows; otherwise unified.";
	if (mode === "unified") return "Always render a single unified diff column.";
	return "Auto: split when terminal is wide enough, otherwise unified.";
}

function diffIndicatorDescription(mode: DiffIndicatorMode): string {
	if (mode === "classic") return "Classic +/- gutters on changed lines.";
	if (mode === "none") return "No change indicators; rely on color alone.";
	return "Vertical bar indicators on changed lines (default).";
}

function diffPaletteDescription(mode: DiffPaletteMode): string {
	if (mode === "claude")
		return "Fixed Claude red/green palette; removed lines skip syntax highlight.";
	return "Diff colors follow the active theme (default).";
}

/** Extra feature toggle item: binary on/off with state-dependent description; takes effect after restart. */
function featureToggleSetting(
	id: string,
	label: string,
	onDescription: string,
	offDescription: string,
	current: boolean,
) {
	const setting = {
		id,
		label,
		description: current ? onDescription : offDescription,
		currentValue: current ? "on" : "off",
		values: ["on", "off"],
	};
	return {
		setting,
		apply(on: boolean): void {
			setting.currentValue = on ? "on" : "off";
			setting.description = on ? onDescription : offDescription;
		},
	};
}

function buildExcludeRenderersSubmenu(
	onClose: () => void,
	onLiveChange: () => void,
): {
	render: (width: number) => string[];
	invalidate: () => void;
	handleInput: (data: string) => void;
} {
	// Case-insensitive merge of candidates and user list: avoid adding a duplicate "agent" row when "Agent" is saved.
	const candidates = mergeExcludeRendererCandidates(config.excludeRenderers);
	const items = candidates.map((name) => ({
		id: name,
		label: name,
		description: `Use Pi native renderer for ${name} instead of Claude Code styling.`,
		currentValue: isExcludedRenderer(name, config.excludeRenderers) ? "exclude" : "style",
		values: ["style", "exclude"],
	}));
	const list = new SettingsList(
		items,
		Math.min(8, Math.max(4, items.length)),
		getSettingsListTheme(),
		(id: string, value: string) => {
			updateConfig({
				excludeRenderers: withExcludeRendererToggle(
					config.excludeRenderers,
					id,
					value === "exclude",
				),
			});
			onLiveChange();
		},
		() => onClose(),
		{ enableSearch: candidates.length > 8 },
	);
	return {
		render: (width: number) => [
			...list.render(width),
			"",
			// Extra hint: Esc returns to the Style section list.
			truncateToWidth("  Esc back to Style settings", width),
		],
		invalidate: () => list.invalidate(),
		handleInput: (data: string) => list.handleInput(data),
	};
}

/**
 * Manual input submenu. `accept` returns a string to commit, undefined to cancel, or null to show `invalid`.
 */
function buildValueInputSubmenu(
	theme: any,
	options: {
		prompt: string;
		initial: string;
		hint: string;
		accept: (raw: string) => string | null | undefined;
		invalid?: (raw: string) => string;
	},
	closeSubmenu: (selected?: string) => void,
): {
	render: (width: number) => string[];
	invalidate: () => void;
	handleInput: (data: string) => void;
} {
	const input = new Input();
	let error = "";
	input.setValue(options.initial);
	input.onSubmit = (value: string) => {
		const raw = value.trim();
		const next = options.accept(raw);
		if (next === undefined) {
			closeSubmenu();
			return;
		}
		if (next === null) {
			error = options.invalid?.(raw) ?? "Invalid value";
			return;
		}
		closeSubmenu(next);
	};
	input.onEscape = () => closeSubmenu();
	return {
		render: (width: number) => {
			const safe = Math.max(0, Math.floor(width));
			const lines = [
				theme.fg("dim", options.prompt),
				...input.render(safe),
				truncateToWidth(theme.fg("dim", options.hint), safe),
			];
			if (error !== "") lines.push(theme.fg("dim", `  ${error}`));
			return lines;
		},
		invalidate: () => {},
		handleInput: (data: string) => input.handleInput(data),
	};
}

/** Numeric item: prefill current value, empty input cancels, invalid input keeps an error; also accepts `follow` when allowFollow is set. */
function buildNumberInputSubmenu(
	theme: any,
	setting: { label: string; currentValue: string },
	closeSubmenu: (selected?: string) => void,
	allowAuto = false,
	allowFollow = false,
) {
	return buildValueInputSubmenu(
		theme,
		{
			prompt: `  ${setting.label} — custom value:`,
			initial: setting.currentValue,
			hint: allowFollow
				? "  Enter to apply · Esc to go back · follow = Preview lines"
				: "  Enter to apply · Esc to go back",
			accept: (raw) =>
				raw === ""
					? undefined
					: (allowAuto && raw === "auto") || (allowFollow && raw === "follow")
						? raw
						: Number.isFinite(Number(raw))
							? raw
							: null,
			invalid: (raw) => `Invalid ${allowAuto || allowFollow ? "value" : "number"}: "${raw}"`,
		},
		closeSubmenu,
	);
}

/** Section tabs for /ccstyle — matches Zentui-style "A / B / C" headers. */
type CcstyleSection = {
	id:
		| "essentials"
		| "advanced-style"
		| "advanced-features"
		| "advanced-ui"
		| "advanced-diff"
		| "advanced-thinking";
	label: string;
	items: any[];
};

function isForwardTabKey(data: string): boolean {
	return data === "\t" || matchesKey(data, "tab");
}

function isBackTabKey(data: string): boolean {
	// CSI Z is the common terminal encoding for Shift+Tab.
	return data === "\x1b[Z" || matchesKey(data, "shift+tab");
}

function renderPanelRule(theme: any, width: number): string {
	return theme.fg("dim", "─".repeat(Math.max(0, width)));
}

function renderSectionTabBar(
	theme: any,
	sections: readonly { label: string }[],
	activeIndex: number,
	width: number,
): string {
	const pieces: string[] = [];
	for (let i = 0; i < sections.length; i++) {
		if (i > 0) pieces.push(theme.fg("dim", " / "));
		const label = sections[i]?.label ?? "";
		pieces.push(
			i === activeIndex
				? theme.fg("text", typeof theme.bold === "function" ? theme.bold(label) : label)
				: theme.fg("dim", label),
		);
	}
	return truncateToWidth(pieces.join(""), Math.max(0, width));
}

export async function showCcstylePanel(
	ctx: any,
	hooks: CcstylePanelHooks,
	toolGrouping?: ToolGroupingHooks,
	compactThinking?: CompactThinkingController,
): Promise<void> {
	if (ctx?.mode !== "tui" || !ctx?.hasUI || typeof ctx.ui?.custom !== "function") {
		ctx.ui?.notify?.("/ccstyle requires TUI mode", "warning");
		return;
	}

	// The panel is a prompt: notify host pi that we are waiting for user input (OSC 7501).
	const blocked = { blocked: { kind: "question", message: "Adjusting ccstyle settings" } };
	await ctx.ui.custom((tui: any, theme: any, keys: any, done: () => void) => {
		setInjectedKeybindings(keys);
		const modeSetting = {
			id: "mode",
			label: "Mode",
			description: modeSettingDescription(config.mode),
			currentValue: config.mode,
			values: ["on", "compact", "off"],
		};
		// Tracks whether a nested submenu is open so Tab switches sections
		// only at the top level (mirrors Zentui settings: Tab = switch sections).
		let nestedSubmenuOpen = false;
		let nestedHint = "";
		const excludeSetting = {
			id: "excludeRenderers",
			label: "Exclude tools",
			description: excludeRenderersDescription(config.excludeRenderers),
			currentValue: formatExcludeRenderers(config.excludeRenderers),
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) => {
				nestedSubmenuOpen = true;
				nestedHint = "  Enter/Space to toggle · Esc back to Style";
				return buildExcludeRenderersSubmenu(
					() => {
						nestedSubmenuOpen = false;
						nestedHint = "";
						excludeSetting.currentValue = formatExcludeRenderers(config.excludeRenderers);
						excludeSetting.description = excludeRenderersDescription(config.excludeRenderers);
						closeSubmenu();
					},
					() => {
						excludeSetting.currentValue = formatExcludeRenderers(config.excludeRenderers);
						excludeSetting.description = excludeRenderersDescription(config.excludeRenderers);
						hooks.refreshCurrentTranscript(ctx);
					},
				);
			},
		};
		const toolLabelClipSetting = {
			id: "toolLabelClip",
			label: "Tool label clip",
			description:
				"Max characters for path/command/name in single and grouped tool summaries; 0 fits available width. Enter to type a custom value.",
			currentValue: String(config.toolLabelClip),
			values: [...TOOL_LABEL_CLIP_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, toolLabelClipSetting, closeSubmenu),
		};
		const diffViewSetting = {
			id: "diffViewMode",
			label: "Diff layout",
			description: diffViewModeDescription(config.diffViewMode),
			currentValue: config.diffViewMode,
			values: [...DIFF_VIEW_MODES],
		};
		const diffIndicatorSetting = {
			id: "diffIndicatorMode",
			label: "Diff indicator",
			description: diffIndicatorDescription(config.diffIndicatorMode),
			currentValue: config.diffIndicatorMode,
			values: [...DIFF_INDICATOR_MODES],
		};
		const diffPaletteSetting = {
			id: "diffPalette",
			label: "Diff palette",
			description: diffPaletteDescription(config.diffPalette),
			currentValue: config.diffPalette,
			values: [...DIFF_PALETTE_MODES],
		};
		const diffSplitSetting = {
			id: "diffSplitMinWidth",
			label: "Split min width",
			description:
				"Minimum terminal width before auto/split layout uses side-by-side columns. Enter to type a custom value.",
			currentValue: String(config.diffSplitMinWidth),
			values: [...DIFF_SPLIT_MIN_WIDTH_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, diffSplitSetting, closeSubmenu),
		};
		const diffCollapsedSetting = {
			id: "editDiffCollapsedLines",
			label: "Edit collapsed lines",
			description: `Auto shows small diffs in full and collapses large ones to a summary. A number caps the body at that many lines (${expandShortcutText()} / click to expand). 0 hides the body; Collapsed preview still shows a few lines. Write uses its own setting below.`,
			currentValue: String(config.editDiffCollapsedLines),
			values: [...DIFF_COLLAPSED_LINES_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, diffCollapsedSetting, closeSubmenu, true),
		};
		const writeDiffCollapsedSetting = {
			id: "writeDiffCollapsedLines",
			label: "Write collapsed lines",
			description:
				"Write-only collapsed body lines. 0 shows the change summary + Collapsed preview. Enter to type a custom value.",
			currentValue: String(config.writeDiffCollapsedLines),
			values: [...WRITE_DIFF_COLLAPSED_LINES_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, writeDiffCollapsedSetting, closeSubmenu),
		};
		const diffCollapsedPreviewSetting = {
			id: "diffCollapsedPreviewLines",
			label: "Collapsed preview",
			description:
				"Lines shown under a collapsed diff. Auto = up to 3 for pure additions/removals, up to 5 when the block has both sides. 0 = summary only.",
			currentValue: String(config.diffCollapsedPreviewLines),
			values: ["auto", "0", "1", "2", "3", "5"],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, diffCollapsedPreviewSetting, closeSubmenu, true),
		};
		const diffWordWrapSetting = {
			id: "diffWordWrap",
			label: "Diff word wrap",
			description: config.diffWordWrap
				? "Long diff lines wrap within the panel width."
				: "Long diff lines are truncated to the panel width.",
			currentValue: config.diffWordWrap ? "on" : "off",
			values: ["on", "off"],
		};
		const expandedInputSetting = {
			id: "expandedInputMaxLines",
			label: "Expanded input lines",
			description:
				"Max Input section lines in an expanded tool card. Overflow shows click to show more. Default 5.",
			currentValue: String(config.expandedInputMaxLines),
			values: [...EXPANDED_INPUT_MAX_LINES_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, expandedInputSetting, closeSubmenu),
		};
		const expandedOutputSetting = {
			id: "expandedOutputMaxLines",
			label: "Expanded output lines",
			description:
				"Max Output section lines in an expanded tool card. Overflow shows click to show more. Default 10.",
			currentValue: String(config.expandedOutputMaxLines),
			values: [...EXPANDED_OUTPUT_MAX_LINES_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, expandedOutputSetting, closeSubmenu),
		};
		const expandedMaxSetting = {
			id: "expandedPreviewMaxLines",
			label: "Expanded max lines",
			description: "Max TaskList body lines when expanded. Expanded diffs show every line.",
			currentValue: String(config.expandedPreviewMaxLines),
			values: [...EXPANDED_PREVIEW_MAX_LINES_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, expandedMaxSetting, closeSubmenu),
		};
		const thinkingTitleSetting = {
			id: "useSummaryTitlesAsThinkingTitle",
			label: "Summary title",
			description: "Use the latest provider summary as the active thinking title.",
			currentValue: config.useSummaryTitlesAsThinkingTitle ? "on" : "off",
			values: ["on", "off"],
		};
		const thinkingPreviewSetting = {
			id: "previewLines",
			label: "Preview lines",
			description:
				"Raw preview lines when the summary stream is off (blank lines skipped); 0 hides the body.",

			currentValue: String(config.previewLines),
			values: [...THINKING_PREVIEW_LINES_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, thinkingPreviewSetting, closeSubmenu),
		};
		const completedThinkingPreviewSetting = {
			id: "completedPreviewLines",
			label: "Completed preview",
			description:
				"Thinking preview lines once the run finishes; follow = same as Preview lines. Enter to type a custom value or follow.",
			currentValue:
				config.completedPreviewLines === null ? "follow" : String(config.completedPreviewLines),
			values: [...COMPLETED_THINKING_PREVIEW_LINES_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, completedThinkingPreviewSetting, closeSubmenu, false, true),
		};
		const thinkingAnimationSetting = {
			id: "animationIntervalMs",
			label: "Animation interval ms",
			description: "Streaming refresh interval: duration tick and compact summary sweep.",
			currentValue: String(config.animationIntervalMs),
			values: [...THINKING_ANIMATION_INTERVAL_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, thinkingAnimationSetting, closeSubmenu),
		};
		const thinkingExpandedSetting = {
			id: "thinkingExpandedMaxLines",
			label: "Expanded max lines",
			description:
				"Expanded thinking shows this many tail lines first; expand again for the full body.",
			currentValue: String(config.thinkingExpandedMaxLines),
			values: [...THINKING_EXPANDED_MAX_LINES_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, thinkingExpandedSetting, closeSubmenu),
		};
		const thinkingLiveSummarySetting = {
			id: "thinkingLiveSummary",
			label: "Thinking document",
			description:
				"One-line thinking status with a single latest line; expanding shows the full reasoning document. Off restores the legacy raw preview.",
			currentValue: config.thinkingLiveSummary ? "on" : "off",
			values: ["on", "off"],
		};
		const thinkingSummaryLimitSetting = {
			id: "thinkingSummaryLimit",
			label: "Collapsed body lines",
			description:
				"Number of latest body lines kept under the collapsed thinking status. 0 = header only (OpenCode-style); default 0.",
			currentValue: String(config.thinkingSummaryLimit),
			values: [...THINKING_SUMMARY_LIMIT_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, thinkingSummaryLimitSetting, closeSubmenu),
		};
		const thinkingDocumentMaxLinesSetting = {
			id: "thinkingDocumentMaxLines",
			label: "Document max lines",
			description:
				"Expanded thinking keeps this many tail lines. 0 shows the full reasoning document (default).",
			currentValue: String(config.thinkingDocumentMaxLines),
			values: [...THINKING_DOCUMENT_MAX_LINES_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, thinkingDocumentMaxLinesSetting, closeSubmenu),
		};
		const showRawThinkingSetting = {
			id: "showRawThinking",
			label: "Show raw thinking",
			description:
				"Kept for backward compatibility. Document mode always shows the full reasoning; legacy raw preview already shows raw text.",
			currentValue: config.showRawThinking ? "on" : "off",
			values: ["on", "off"],
		};
		const startupHeaderSetting = {
			id: "showStartupHeader",
			label: "Startup header",
			description: config.showStartupHeader
				? "Show the custom startup header (mascot + tips + Loaded) on new sessions."
				: "Use Pi's native startup header instead.",
			currentValue: config.showStartupHeader ? "on" : "off",
			values: ["on", "off"],
		};
		const startupAnimationSetting = {
			id: "startupAnimation",
			label: "Header animation",
			description: config.startupAnimation
				? "Play the π mascot build-up once per process."
				: "Always show the settled mascot frame (also skips replay on /reload).",
			currentValue: config.startupAnimation ? "on" : "off",
			values: ["on", "off"],
		};
		const quietStartupSetting = {
			id: "quietStartup",
			label: "Quiet startup",
			description: config.quietStartup
				? "Hide Pi's native startup resource listing (header Loaded panel covers it). Next session applies."
				: "Keep Pi's native startup resource listing.",
			currentValue: config.quietStartup ? "on" : "off",
			values: ["on", "off"],
		};
		const sloganDescription = (): string =>
			config.startupSlogan
				? `Header slogan below cwd, in its own color (${config.startupSloganColor}). Empty to hide.`
				: "No header slogan. Set text to show a one-liner below cwd in its own color.";
		const sloganSetting = {
			id: "startupSlogan",
			label: "Header slogan",
			description: sloganDescription(),
			currentValue: config.startupSlogan || "(off)",
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) => {
				nestedSubmenuOpen = true;
				nestedHint = "  Enter to apply · Esc back to UI";
				return buildValueInputSubmenu(
					theme,
					{
						prompt: "  Header slogan — one line (empty hides):",
						initial: config.startupSlogan,
						hint: "  Enter to apply · Esc to go back",
						accept: (raw) =>
							raw.length > MAX_STARTUP_SLOGAN_LENGTH ? null : (raw as string | undefined),
						invalid: (raw) => `Too long (${raw.length}/${MAX_STARTUP_SLOGAN_LENGTH}).`,
					},
					(selected) => {
						nestedSubmenuOpen = false;
						nestedHint = "";
						closeSubmenu(selected);
					},
				);
			},
		};
		const sloganColorSetting = {
			id: "startupSloganColor",
			label: "Slogan color",
			description: `Theme slot for the header slogan (default accent, independent of body text).`,
			currentValue: config.startupSloganColor,
			values: [...STARTUP_SLOGAN_COLORS],
		};
		const scrollStepSetting = {
			id: "scrollStepLines",
			label: "Scroll step",
			description: "Mouse wheel scroll lines in fullscreen mode.",
			currentValue: String(config.scrollStepLines),
			values: [...SCROLL_STEP_LINES_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, scrollStepSetting, closeSubmenu),
		};
		const stickyUserMessageSetting = {
			id: "stickyUserMessage",
			label: "Sticky user message",
			description: config.stickyUserMessage
				? "Fullscreen: pin a user message's first line once it scrolls off the top edge, until the next one takes over."
				: "User messages scroll normally.",
			currentValue: config.stickyUserMessage ? "on" : "off",
			values: ["on", "off"],
		};
		const cleanCopySetting = {
			id: "cleanCopy",
			label: "Clean copy",
			description: config.cleanCopy
				? "Fullscreen selection copy drops tool tree guides, code-box borders and expand hints."
				: "Fullscreen selection copy keeps rendered guides and hints.",
			currentValue: config.cleanCopy ? "on" : "off",
			values: ["on", "off"],
		};
		const completionBellSetting = {
			id: "completionBellAfterSec",
			label: "Completion bell",
			description:
				"Ring the terminal bell when a turn takes longer than N seconds. 0 disables. Enter to type a custom value.",
			currentValue: String(config.completionBellAfterSec),
			values: [...COMPLETION_BELL_AFTER_SEC_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, completionBellSetting, closeSubmenu),
		};
		const livePreviewLinesSetting = {
			id: "liveToolPreviewLines",
			label: "Live preview lines",
			description: "Bash tail preview rows while running and after settle.",
			currentValue: String(config.liveToolPreviewLines),
			values: [...LIVE_TOOL_PREVIEW_LINES_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, livePreviewLinesSetting, closeSubmenu),
		};
		const streamThrottleSetting = {
			id: "streamThrottleMs",
			label: "Stream throttle",
			description:
				"Merge streaming assistant redraws to one frame per N ms. 0 redraws every token (higher CPU on long answers).",
			currentValue: String(config.streamThrottleMs),
			values: [...STREAM_THROTTLE_MS_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, streamThrottleSetting, closeSubmenu),
		};
		const scrollButtonSetting = {
			id: "scrollButtonMode",
			label: "Scroll button mode",
			description:
				config.scrollButtonMode === "dock"
					? "Fullscreen: show the extension's compact Jump to latest row."
					: "Fullscreen: use Pi's native floating Jump to latest overlay.",
			currentValue: config.scrollButtonMode,
			values: [...SCROLL_BUTTON_MODES],
		};

		// Extra feature toggles: registered at extension load time; toggling takes effect after restart (/reload).
		const contextCommandToggle = featureToggleSetting(
			"enableContextCommand",
			"Context usage",
			"/context shows context-window distribution with previews. Next restart applies.",
			"Context command disabled.",
			config.enableContextCommand,
		);
		const agentSummaryToggle = featureToggleSetting(
			"enableAgentSummary",
			"Agent summary",
			"Append per-round tool stats after each agent turn. Next restart applies.",
			"Agent summary disabled.",
			config.enableAgentSummary,
		);
		const workingMessageToggle = featureToggleSetting(
			"enableWorkingMessage",
			"Working message",
			"Extend Working... footer with token count and elapsed time. Next restart applies.",
			"Native Working... footer only.",
			config.enableWorkingMessage,
		);
		const pathHyperlinksToggle = featureToggleSetting(
			"enablePathHyperlinks",
			"Path hyperlinks",
			"File paths in tool titles become clickable OSC8 links. Next restart applies.",
			"Path hyperlinks disabled.",
			config.enablePathHyperlinks,
		);
		const livePreviewToggle = featureToggleSetting(
			"liveToolPreview",
			"Live bash preview",
			"Show bash output tail while running and after settle. Next restart applies.",
			"Live bash preview disabled, Pending-only.",
			config.liveToolPreview,
		);
		const editorPrefixSetting = {
			id: "enableEditorPrefix",
			label: "Editor prefix",
			description: config.enableEditorPrefix
				? "Show ❯ before the input line; color follows thinking level / bash mode."
				: "Plain input line, no ❯ glyph.",
			currentValue: config.enableEditorPrefix ? "on" : "off",
			values: ["on", "off"],
		};
		const featureToggles: Record<string, { apply: (on: boolean) => void }> = {
			enableContextCommand: contextCommandToggle,
			enableAgentSummary: agentSummaryToggle,
			enableWorkingMessage: workingMessageToggle,
			enablePathHyperlinks: pathHyperlinksToggle,
			liveToolPreview: livePreviewToggle,
		};

		const onSettingChange = (id: string, value: string) => {
			if (id === "enableEditorPrefix") {
				const enabled = value === "on";
				updateConfig({ enableEditorPrefix: enabled });
				editorPrefixSetting.currentValue = enabled ? "on" : "off";
				editorPrefixSetting.description = enabled
					? "Show ❯ before the input line; color follows thinking level / bash mode."
					: "Plain input line, no ❯ glyph.";
				// Since pi 1.5.0 setEditorComponent no longer evicts the panel from the render tree: the new editor appears after the panel closes.
				if (config.enableEditorPrefix) applyPromptEditor(ctx, { force: true });
				else clearPromptEditor(ctx, { force: true });
				ctx.ui.notify(`Updated ${id}: ${value}`, "info");
				return;
			}
			// Extra feature toggles: key name matches boolean config field 1:1; takes effect after restart.
			const featureToggle = featureToggles[id];
			if (featureToggle) {
				updateConfig({ [id]: value === "on" } as Partial<Config>);
				featureToggle.apply(value === "on");
				ctx.ui.notify(`Updated ${id}: ${value} (next restart)`, "info");
				return;
			}
			switch (id) {
				case "toolLabelClip":
					updateConfig({
						toolLabelClip: pickToolLabelClip(value),
					});
					toolLabelClipSetting.currentValue = String(config.toolLabelClip);
					break;
				case "mode": {
					const mode = value as CompactStyleMode;
					modeSetting.description = modeSettingDescription(mode);
					hooks.applyStyleMode(mode, ctx, toolGrouping);
					return;
				}
				case "excludeRenderers":
					excludeSetting.currentValue = formatExcludeRenderers(config.excludeRenderers);
					excludeSetting.description = excludeRenderersDescription(config.excludeRenderers);
					return;
				case "diffViewMode":
					updateConfig({ diffViewMode: value as DiffViewMode });
					diffViewSetting.description = diffViewModeDescription(config.diffViewMode);
					break;
				case "diffIndicatorMode":
					updateConfig({ diffIndicatorMode: value as DiffIndicatorMode });
					diffIndicatorSetting.description = diffIndicatorDescription(config.diffIndicatorMode);
					break;
				case "diffPalette":
					updateConfig({ diffPalette: value as DiffPaletteMode });
					diffPaletteSetting.description = diffPaletteDescription(config.diffPalette);
					break;
				case "diffSplitMinWidth":
					updateConfig({
						diffSplitMinWidth: pickPositiveInt(value, DEFAULT_CONFIG.diffSplitMinWidth, 40, 300),
					});
					diffSplitSetting.currentValue = String(config.diffSplitMinWidth);
					break;
				case "editDiffCollapsedLines":
					updateConfig({
						editDiffCollapsedLines: pickEditDiffCollapsedLines(
							value,
							DEFAULT_CONFIG.editDiffCollapsedLines,
						),
					});
					diffCollapsedSetting.currentValue = String(config.editDiffCollapsedLines);
					break;
				case "writeDiffCollapsedLines":
					updateConfig({
						writeDiffCollapsedLines: pickPositiveInt(
							value,
							DEFAULT_CONFIG.writeDiffCollapsedLines,
							0,
							500,
						),
					});
					writeDiffCollapsedSetting.currentValue = String(config.writeDiffCollapsedLines);
					break;
				case "diffCollapsedPreviewLines":
					updateConfig({
						diffCollapsedPreviewLines: pickDiffCollapsedPreviewLines(
							value,
							DEFAULT_CONFIG.diffCollapsedPreviewLines,
						),
					});
					diffCollapsedPreviewSetting.currentValue = String(config.diffCollapsedPreviewLines);
					break;
				case "diffWordWrap":
					updateConfig({ diffWordWrap: value === "on" });
					diffWordWrapSetting.description = config.diffWordWrap
						? "Long diff lines wrap within the panel width."
						: "Long diff lines are truncated to the panel width.";
					break;
				case "expandedInputMaxLines":
					updateConfig({
						expandedInputMaxLines: pickPositiveInt(
							value,
							DEFAULT_CONFIG.expandedInputMaxLines,
							1,
							5_000,
						),
					});
					expandedInputSetting.currentValue = String(config.expandedInputMaxLines);
					break;
				case "expandedOutputMaxLines":
					updateConfig({
						expandedOutputMaxLines: pickPositiveInt(
							value,
							DEFAULT_CONFIG.expandedOutputMaxLines,
							1,
							5_000,
						),
					});
					expandedOutputSetting.currentValue = String(config.expandedOutputMaxLines);
					break;
				case "expandedPreviewMaxLines":
					updateConfig({
						expandedPreviewMaxLines: pickPositiveInt(
							value,
							DEFAULT_CONFIG.expandedPreviewMaxLines,
							10,
							50_000,
						),
					});
					expandedMaxSetting.currentValue = String(config.expandedPreviewMaxLines);
					break;
				case "useSummaryTitlesAsThinkingTitle":
					updateConfig({ useSummaryTitlesAsThinkingTitle: value === "on" });
					break;
				case "previewLines":
					updateConfig({ previewLines: pickPositiveInt(value, DEFAULT_CONFIG.previewLines, 0) });
					thinkingPreviewSetting.currentValue = String(config.previewLines);
					break;
				case "completedPreviewLines":
					updateConfig({
						completedPreviewLines: value === "follow" ? null : pickCompletedPreviewLines(value),
					});
					completedThinkingPreviewSetting.currentValue =
						config.completedPreviewLines === null ? "follow" : String(config.completedPreviewLines);
					break;
				case "animationIntervalMs":
					updateConfig({
						animationIntervalMs: pickPositiveNumber(value, DEFAULT_CONFIG.animationIntervalMs),
					});
					thinkingAnimationSetting.currentValue = String(config.animationIntervalMs);
					break;
				case "thinkingExpandedMaxLines":
					updateConfig({
						thinkingExpandedMaxLines: pickPositiveInt(
							value,
							DEFAULT_CONFIG.thinkingExpandedMaxLines,
							10,
							50_000,
						),
					});
					thinkingExpandedSetting.currentValue = String(config.thinkingExpandedMaxLines);
					break;
				case "thinkingLiveSummary":
					updateConfig({ thinkingLiveSummary: value === "on" });
					thinkingLiveSummarySetting.currentValue = config.thinkingLiveSummary ? "on" : "off";
					break;
				case "thinkingSummaryLimit":
					updateConfig({
						thinkingSummaryLimit: pickPositiveInt(
							value,
							DEFAULT_CONFIG.thinkingSummaryLimit,
							0,
							50,
						),
					});
					thinkingSummaryLimitSetting.currentValue = String(config.thinkingSummaryLimit);
					break;
				case "thinkingDocumentMaxLines":
					updateConfig({
						thinkingDocumentMaxLines: pickPositiveInt(
							value,
							DEFAULT_CONFIG.thinkingDocumentMaxLines,
							0,
							50_000,
						),
					});
					thinkingDocumentMaxLinesSetting.currentValue = String(config.thinkingDocumentMaxLines);
					break;
				case "showRawThinking":
					updateConfig({ showRawThinking: value === "on" });
					showRawThinkingSetting.currentValue = config.showRawThinking ? "on" : "off";
					break;
				case "stickyUserMessage": {
					updateConfig({ stickyUserMessage: value === "on" });
					stickyUserMessageSetting.description = config.stickyUserMessage
						? "Fullscreen: pin a user message's first line once it scrolls off the top edge, until the next one takes over."
						: "User messages scroll normally.";
					break;
				}
				case "scrollButtonMode": {
					updateConfig({ scrollButtonMode: value as ScrollButtonMode });
					scrollButtonSetting.description =
						config.scrollButtonMode === "dock"
							? "Fullscreen: show the extension's compact Jump to latest row."
							: "Fullscreen: use Pi's native floating Jump to latest overlay.";
					break;
				}
				case "cleanCopy": {
					updateConfig({ cleanCopy: value === "on" });
					cleanCopySetting.description = config.cleanCopy
						? "Fullscreen selection copy drops tool tree guides, code-box borders and expand hints."
						: "Fullscreen selection copy keeps rendered guides and hints.";
					break;
				}
				case "showStartupHeader": {
					const enabled = value === "on";
					updateConfig({ showStartupHeader: enabled });
					startupHeaderSetting.description = config.showStartupHeader
						? "Show the custom startup header (mascot + tips + Loaded) on new sessions."
						: "Use Pi's native startup header instead.";
					// Live toggle: on -> custom header; off -> native default header.
					if (enabled) applyStartupHeader(ctx);
					else clearStartupHeader(ctx);
					break;
				}
				case "startupAnimation":
					updateConfig({ startupAnimation: value === "on" });
					startupAnimationSetting.description = config.startupAnimation
						? "Play the π mascot build-up once per process."
						: "Always show the settled mascot frame (also skips replay on /reload).";
					break;
				case "startupSlogan":
					updateConfig({ startupSlogan: value === "(off)" ? "" : value });
					sloganSetting.currentValue = config.startupSlogan || "(off)";
					sloganSetting.description = sloganDescription();
					break;
				case "startupSloganColor":
					updateConfig({ startupSloganColor: value as Config["startupSloganColor"] });
					break;
				case "quietStartup": {
					const on = value === "on";
					updateConfig({ quietStartup: on });
					quietStartupSetting.description = on
						? "Hide Pi's native startup resource listing (header Loaded panel covers it). Next session applies."
						: "Keep Pi's native startup resource listing.";
					// Write explicitly to Pi's own settings (~/.pi/agent/settings.json); takes effect next session.
					try {
						createQuietStartupFile().write(on);
					} catch {
						/* best effort */
					}
					break;
				}
				case "scrollStepLines":
					updateConfig({
						scrollStepLines: pickPositiveInt(value, DEFAULT_CONFIG.scrollStepLines, 1, 50),
					});
					scrollStepSetting.currentValue = String(config.scrollStepLines);
					break;
				case "completionBellAfterSec":
					updateConfig({
						completionBellAfterSec: pickPositiveInt(
							value,
							DEFAULT_CONFIG.completionBellAfterSec,
							0,
							3600,
						),
					});
					completionBellSetting.currentValue = String(config.completionBellAfterSec);
					break;
				case "liveToolPreviewLines":
					updateConfig({
						liveToolPreviewLines: pickPositiveInt(
							value,
							DEFAULT_CONFIG.liveToolPreviewLines,
							1,
							50,
						),
					});
					livePreviewLinesSetting.currentValue = String(config.liveToolPreviewLines);
					break;
				case "streamThrottleMs":
					updateConfig({
						streamThrottleMs: pickPositiveInt(value, DEFAULT_CONFIG.streamThrottleMs, 0, 1_000),
					});
					streamThrottleSetting.currentValue = String(config.streamThrottleMs);
					break;
				default:
					return;
			}
			compactThinking?.updateConfig(getCompactThinkingConfig());
			hooks.refreshCurrentTranscript(ctx);
			ctx.ui.notify(`Updated ${id}: ${value}`, "info");
		};

		// Progressive disclosure (NN/g + Android settings guidelines):
		// Essentials holds the 9 core items users see right away; Advanced keeps all
		// advanced/legacy toggles grouped by area. Keys in DEPRECATED_CONFIG_KEYS appear in
		// no section — legacy configs still work, but new users do not see them.
		const sections: CcstyleSection[] = [
			{
				id: "essentials",
				label: "Essentials",
				items: [
					modeSetting,
					stickyUserMessageSetting,
					scrollStepSetting,
					livePreviewToggle.setting,
					startupHeaderSetting,
					diffViewSetting,
					diffIndicatorSetting,
					thinkingLiveSummarySetting,
					pathHyperlinksToggle.setting,
				],
			},
			{
				id: "advanced-style",
				label: "Advanced · Style",
				items: [excludeSetting],
			},
			{
				id: "advanced-features",
				label: "Advanced · Features",
				items: [
					contextCommandToggle.setting,
					agentSummaryToggle.setting,
					workingMessageToggle.setting,
				],
			},
			{
				id: "advanced-ui",
				label: "Advanced · UI",
				items: [
					expandedInputSetting,
					expandedOutputSetting,
					expandedMaxSetting,
					toolLabelClipSetting,
					scrollButtonSetting,
					cleanCopySetting,
					startupAnimationSetting,
					sloganSetting,
					sloganColorSetting,
					quietStartupSetting,
					completionBellSetting,
					livePreviewLinesSetting,
					streamThrottleSetting,
					editorPrefixSetting,
				],
			},
			{
				id: "advanced-diff",
				label: "Advanced · Diff",
				items: [
					diffPaletteSetting,
					diffSplitSetting,
					diffCollapsedSetting,
					writeDiffCollapsedSetting,
					diffCollapsedPreviewSetting,
					diffWordWrapSetting,
				],
			},
			{
				id: "advanced-thinking",
				label: "Advanced · Thinking",
				items: [
					thinkingTitleSetting,
					thinkingPreviewSetting,
					completedThinkingPreviewSetting,
					thinkingAnimationSetting,
					thinkingExpandedSetting,
					thinkingSummaryLimitSetting,
					thinkingDocumentMaxLinesSetting,
					showRawThinkingSetting,
				],
			},
		];

		let activeSection = 0;
		const settingsTheme = getSettingsListTheme();
		const lists = sections.map(
			(section) =>
				new SettingsList(
					section.items,
					Math.min(8, Math.max(section.items.length, 1)),
					settingsTheme,
					onSettingChange,
					() => done(),
					{ enableSearch: false },
				),
		);

		const activeList = () => lists[activeSection]!;

		const switchSection = (delta: number) => {
			if (nestedSubmenuOpen) return;
			activeSection = (activeSection + delta + sections.length) % sections.length;
		};

		/** Numeric item: when the selected item has submenu + values, Space cycles presets without opening the submenu. */
		const cyclePresetInList = (list: InstanceType<typeof SettingsList>): boolean => {
			const internal = list as unknown as {
				submenuComponent: unknown;
				items: {
					id: string;
					currentValue: string;
					submenu?: unknown;
					values?: readonly string[];
				}[];
				selectedIndex: number;
			};
			if (internal.submenuComponent) return false;
			const item = internal.items[internal.selectedIndex];
			if (!item?.submenu || !item.values?.length) return false;
			const i = item.values.indexOf(item.currentValue);
			item.currentValue = item.values[i === -1 ? 0 : (i + 1) % item.values.length]!;
			onSettingChange(item.id, item.currentValue);
			return true;
		};

		return {
			render(width: number): string[] {
				const safeWidth = Math.max(0, Math.floor(width));
				const rule = renderPanelRule(theme, safeWidth);
				const body = activeList().render(safeWidth);
				// Drop SettingsList's built-in hint — the panel footer below is the single source.
				while (body.length > 0 && body[body.length - 1] === "") body.pop();
				const listHintIndex = body.findIndex(
					(line) =>
						typeof line === "string" &&
						(line.includes("Enter/Space to change") || line.includes("Esc to cancel")),
				);
				const listBody = listHintIndex >= 0 ? body.slice(0, listHintIndex) : body;
				while (listBody.length > 0 && listBody[listBody.length - 1] === "") listBody.pop();

				// Frame: top rule · tabs · mid rule · settings · mid rule · footer · bottom rule
				return [
					rule,
					renderSectionTabBar(theme, sections, activeSection, safeWidth),
					rule,
					...listBody,
					rule,
					truncateToWidth(
						theme.fg(
							"dim",
							nestedHint ||
								`  Enter/Space to change · Enter on numbers types a custom value · Tab/Shift+Tab to switch sections · ${capitalizeKey(selectCancelShortcutText())} to close`,
						),
						safeWidth,
					),
					rule,
				];
			},
			invalidate() {
				for (const list of lists) list.invalidate();
			},
			handleInput(data: string) {
				if (!nestedSubmenuOpen && isForwardTabKey(data)) {
					switchSection(1);
					tui.requestRender();
					return;
				}
				if (!nestedSubmenuOpen && isBackTabKey(data)) {
					switchSection(-1);
					tui.requestRender();
					return;
				}
				const list = activeList();
				// Space cycles presets (skips submenu for numeric items); Enter opens submenu for custom input.
				if (data === " " && cyclePresetInList(list)) {
					tui.requestRender();
					return;
				}
				list.handleInput?.(data);
				tui.requestRender();
			},
		};
	}, blocked);
	// Main transcript remounts after the panel closes; refresh once more to catch toggles that failed tree scan while open.
	hooks.refreshCurrentTranscript(ctx, toolGrouping);
}
