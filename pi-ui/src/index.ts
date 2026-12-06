/**
 * pi-ui — Claude Code feel for Pi, built only on the public extension API.
 *
 * What it installs:
 *   1. startup header with an animated Braille moon, one design
 *      picked at random per session                           ctx.ui.setHeader
 *   2. `❯ ` prompt prefix with two column hanging indent      ctx.ui.setEditorComponent
 *   3. Claude Code working indicator and message              ctx.ui.setWorkingIndicator / setWorkingMessage
 *   4. two line footer (path · branch · model / tokens · context · cost)  ctx.ui.setFooter
 *   5. tool cards for edit / write / bash / read              pi.registerToolRenderer
 *   6. `/context`                                             pi.registerCommand + ctx.getContextUsage
 *
 * No prototype patching, no private fields, no mouse or scroll reimplementation.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { config, loadOptions, setOptions, type Options } from "./config.ts";
import contextCommand from "./context.ts";
import { installWorkingIndicator, installPromptEditor } from "./editor.ts";
import { createFooterComponent } from "./footer.ts";
import { createHeaderComponent, type HeaderMeta } from "./header.ts";
import { createToolRenderers } from "./tools.ts";

function headerMeta(ctx: ExtensionContext): HeaderMeta {
	const cwd = ctx.cwd ?? process.cwd();
	const home = homedir();
	return {
		model: ctx.model ? [ctx.model.provider, ctx.model.id].filter(Boolean).join("/") : undefined,
		cwd: cwd === home ? "~" : cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd,
		thinkingLevel: (ctx as { thinkingLevel?: string }).thinkingLevel,
	};
}

export default function piUi(pi: ExtensionAPI, overrides?: Partial<Options>): void {
	setOptions(overrides);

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
			const meta = headerMeta(ctx);
			ctx.ui.setHeader((tui, theme) =>
				createHeaderComponent(tui, theme, meta, { animate: config.animations }),
			);
		}

		if (config.footer) {
			ctx.ui.setFooter((tui, theme, footerData) => createFooterComponent(ctx, tui, theme, footerData));
		}

		installWorkingIndicator(ctx, config.animations);

		// Deferred one tick so editors other extensions install in their own session_start land first;
		// the wrapper then sits outside them and the `❯ ` prefix survives.
		setTimeout(() => {
			if (ctx.hasUI) installPromptEditor(ctx, config.editorPrefix);
		}, 0);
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
export { formatSummary, parseDiff, renderDiff, rowsForContent, summarizeDiff } from "./diff.ts";
export {
	compactClipboardPaths,
	createEditorFactory,
	decorateEditor,
	indentContinuationLine,
	prefixPromptLine,
} from "./editor.ts";
export { HEADER_TEXT_COLUMN, createHeaderComponent, renderHeaderLines } from "./header.ts";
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
	MASCOT_ROW_COUNT,
	MASCOT_WIDTH,
	mascotDesignName,
	mascotFrame,
	mascotFrameCount,
	mascotLines,
	moonRamp,
	randomDesign,
} from "./mascot.ts";
export { MOON_CELLS_X, MOON_CELLS_Y, MOON_DESIGN_COUNT, MOON_MAX_FRAMES, renderMoon } from "./moon.ts";
export type { MoonDesign, MoonRamp, Rgb } from "./moon.ts";
export type { MascotPaint } from "./mascot.ts";
export { DEFAULT_OPTIONS, config, loadOptions, setOptions } from "./config.ts";
export type { Options } from "./config.ts";
