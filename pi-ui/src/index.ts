/**
 * pi-ui — minimalist Claude Code feel for Pi.
 *
 * What it installs:
 *   1. startup header with an animated Braille moon, one design
 *      picked at random per session                           ctx.ui.setHeader
 *   2. `❯ ` prompt prefix with two column hanging indent      ctx.ui.setEditorComponent
 *   3. two line footer (path · branch · model / context · status · cost)  ctx.ui.setFooter
 *   4. borderless tool cards + auto-grouped `Multiple Tools`  pi.registerToolRenderer + tool-group
 *   5. minimalist borderless `❯ ` user messages               user-message
 *   6. `/context`                                             pi.registerCommand + ctx.getContextUsage
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { config, loadOptions, setOptions, type Options } from "./config.ts";
import contextCommand from "./context.ts";
import { installPromptEditor, removePromptEditor } from "./editor.ts";
import { createFooterComponent } from "./footer.ts";
import { createHeaderComponent } from "./header.ts";
import { installAnchoredToolExpand, installToolGrouping, type ToolGroupingHooks } from "./tool-group.ts";
import { createToolRenderers } from "./tools.ts";
import { installUserMessageStyle, type UserMessageHooks } from "./user-message.ts";
import { watchSystemAppearance } from "./system-appearance.ts";

export default function piUi(pi: ExtensionAPI, overrides?: Partial<Options>): void {
	setOptions(overrides);
	let toolGrouping: ToolGroupingHooks | undefined;
	let anchoredExpand: { shutdown(): void } | undefined;
	let userMessage: UserMessageHooks | undefined;
	let stopAppearance: (() => void) | undefined;

	let initialized = false;
	function initializeRendering(hasUI: boolean): void {
		if (initialized) return;
		initialized = true;
		let settings: unknown;
		try {
			settings = pi.getSettings?.();
		} catch {
			settings = undefined;
		}
		loadOptions(settings, overrides);
		if (hasUI && config.toolCards) {
			anchoredExpand = installAnchoredToolExpand();
		}
		if (hasUI && config.toolCards && config.toolGrouping) {
			toolGrouping = installToolGrouping(() => config.toolCards && config.toolGrouping);
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		initializeRendering(ctx.hasUI);
		if (!ctx.hasUI) return;
		stopAppearance?.();
		stopAppearance = watchSystemAppearance(pi, ctx.ui);
		toolGrouping?.setTheme(ctx.ui.theme);

		if (config.header) {
			ctx.ui.setHeader((tui, theme) =>
				createHeaderComponent(tui, theme, { animate: config.animations }),
			);
		}

		if (config.footer) {
			ctx.ui.setFooter((tui, theme, footerData) => createFooterComponent(ctx, tui, theme, footerData));
		}

		userMessage ??= installUserMessageStyle(() => config.userMessage);
		userMessage.setTheme(ctx.ui.theme);

		installPromptEditor(ctx, config.editorPrefix);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		stopAppearance?.();
		stopAppearance = undefined;
		removePromptEditor(ctx);
		anchoredExpand?.shutdown();
		anchoredExpand = undefined;
		toolGrouping?.shutdown();
		toolGrouping = undefined;
		initialized = false;
		userMessage?.shutdown();
		userMessage = undefined;
	});

	if (config.toolCards) {
		const toolRenderers = createToolRenderers();
		pi.registerToolRenderer((toolName, next) => {
			// On /reload Pi rebuilds history before session_start. The resolver runs
			// just before each ToolExecutionComponent is constructed and appended.
			initializeRendering(true);
			return config.toolCards ? toolRenderers(toolName, next) : next();
		});
	}
	if (config.contextCommand) contextCommand(pi);
}

// Exported for tests and for anyone building their own wiring around the pieces.
export { collectContextParts, contextHealth, formatContextReport, resolveUsedTokens, summarizeUsage } from "./context.ts";
export { createToolRenderers } from "./tools.ts";
export { ToolGroupComponent, anchorScrollBeforeExpand, installAnchoredToolExpand, installToolGrouping } from "./tool-group.ts";
export { formatUserMessageLines, installUserMessageStyle } from "./user-message.ts";
export {
	computeInlineSpans,
	formatSummary,
	parseDiff,
	renderDiff,
	renderDiffHeader,
	resolveDiffPalette,
	rowsForContent,
	summarizeDiff,
} from "./diff.ts";
export {
	classifyToolFailure,
	displayPath,
	failureSummaryText,
	formatToolDuration,
	humanizeToolLabel,
	renderExpandedIo,
	renderToolTitle,
	toolCallSummary,
	truncatePathToWidth,
} from "./tool-format.ts";
export {
	createEditorFactory,
	decorateEditor,
	indentContinuationLine,
	prefixPromptLine,
} from "./editor.ts";
export { HEADER_INTERVAL_MS, createHeaderComponent, headerSceneWidth, renderHeaderLines } from "./header.ts";
export {
	cacheHitRate,
	contextColor,
	contextGauge,
	contextRatio,
	createFooterComponent,
	formatStatus,
	formatTokens,
	renderFooter,
	renderIdentityRow,
	renderStatsRow,
	shortenPath,
	tailPath,
} from "./footer.ts";
export {
	MASCOT_DESIGN_COUNT,
	MASCOT_FRAME_COUNT,
	MASCOT_MAX_WIDTH,
	MASCOT_MIN_WIDTH,
	MASCOT_ROW_COUNT,
	MASCOT_WIDTH,
	mascotDesignName,
	mascotFrame,
	mascotFrameCount,
	mascotLines,
	moonRamp,
	randomDesign,
} from "./mascot.ts";
export {
	MOON_CELLS_X,
	MOON_CELLS_Y,
	MOON_DESIGN_COUNT,
	MOON_MAX_CELLS_X,
	MOON_MAX_FRAMES,
	MOON_MIN_CELLS_X,
	renderMoon,
} from "./moon.ts";
export type { MoonDesign, MoonRamp, MoonRenderOptions, Rgb } from "./moon.ts";
export type { MascotPaint } from "./mascot.ts";
export { DEFAULT_OPTIONS, config, loadOptions, setOptions } from "./config.ts";
export type { Options } from "./config.ts";
