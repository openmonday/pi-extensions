/**
 * pi-ui — minimalist Claude Code feel for Pi.
 *
 * What it installs:
 *   1. startup header with an animated Braille moon, one design
 *      picked at random per session                           ctx.ui.setHeader
 *   2. `❯ ` prompt prefix with two column hanging indent      ctx.ui.setEditorComponent
 *   3. Claude Code breathing star working indicator           ctx.ui.setWorkingIndicator / setWorkingMessage
 *   4. two line footer (path · branch · model / tokens · context · cost)  ctx.ui.setFooter
 *   5. borderless tool cards + auto-grouped `Multiple Tools`  pi.registerToolRenderer + tool-group
 *   6. minimalist borderless `❯ ` user messages               user-message
 *   7. `/context`                                             pi.registerCommand + ctx.getContextUsage
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { config, loadOptions, setOptions, type Options } from "./config.ts";
import contextCommand from "./context.ts";
import { installWorkingIndicator, installPromptEditor } from "./editor.ts";
import { createFooterComponent } from "./footer.ts";
import { createHeaderComponent } from "./header.ts";
import { installToolGrouping, type ToolGroupingHooks } from "./tool-group.ts";
import { createToolRenderers } from "./tools.ts";
import { installUserMessageStyle, type UserMessageHooks } from "./user-message.ts";

export default function piUi(pi: ExtensionAPI, overrides?: Partial<Options>): void {
	setOptions(overrides);
	let toolGrouping: ToolGroupingHooks | undefined;
	let userMessage: UserMessageHooks | undefined;

	// Everything visual is installed per session: Pi resets extension UI between sessions.
	pi.on("session_start", async (_event, ctx) => {
		let settings: unknown;
		try {
			settings = pi.getSettings?.();
		} catch {
			settings = undefined;
		}
		loadOptions(settings, overrides);

		if (!ctx.hasUI) return;

		if (config.header) {
			ctx.ui.setHeader((tui, theme) =>
				createHeaderComponent(tui, theme, { animate: config.animations }),
			);
		}

		if (config.footer) {
			ctx.ui.setFooter((tui, theme, footerData) => createFooterComponent(ctx, tui, theme, footerData));
		}

		installWorkingIndicator(ctx, config.animations);

		toolGrouping ??= installToolGrouping(() => config.toolCards && config.toolGrouping);
		toolGrouping.setTheme(ctx.ui.theme);

		userMessage ??= installUserMessageStyle(() => config.userMessage);
		userMessage.setTheme(ctx.ui.theme);

		// Deferred one tick so editors other extensions install in their own session_start land first;
		// the wrapper then sits outside them and the `❯ ` prefix survives.
		setTimeout(() => {
			if (ctx.hasUI) installPromptEditor(ctx, config.editorPrefix);
		}, 0);
	});

	pi.on("session_shutdown", async () => {
		toolGrouping?.shutdown();
		toolGrouping = undefined;
		userMessage?.shutdown();
		userMessage = undefined;
	});

	if (config.toolCards) {
		const toolRenderers = createToolRenderers();
		pi.registerToolRenderer((toolName, next) => (config.toolCards ? toolRenderers(toolName, next) : next()));
	}
	if (config.contextCommand) contextCommand(pi);
}

// Exported for tests and for anyone building their own wiring around the pieces.
export { collectContextParts, contextHealth, formatContextReport, resolveUsedTokens, summarizeUsage } from "./context.ts";
export { createToolRenderers } from "./tools.ts";
export { ToolGroupComponent, installToolGrouping } from "./tool-group.ts";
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
	WORKING_STAR_GLYPHS,
	WORKING_STAR_INTERVAL_MS,
	compactClipboardPaths,
	createEditorFactory,
	decorateEditor,
	indentContinuationLine,
	installWorkingIndicator,
	prefixPromptLine,
	workingIndicatorFrames,
} from "./editor.ts";
export { HEADER_INTERVAL_MS, createHeaderComponent, headerSceneWidth, renderHeaderLines } from "./header.ts";
export {
	cacheHitRate,
	contextColor,
	contextGauge,
	contextRatio,
	createFooterComponent,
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
