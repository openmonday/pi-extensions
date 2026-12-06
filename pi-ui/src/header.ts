/**
 * Claude Code style startup header: the animated Braille moon on the left, a short identity
 * block on the right, one dim hint line underneath. Borderless by design.
 *
 * One of the moon designs is picked at random per session, so the header differs from run to
 * run. Installed through `ctx.ui.setHeader()`; the component owns its own animation timer and
 * asks the TUI for a render on each tick. Every design settles on a still frame, so the timer
 * stops. When animations are off it renders the first frame once.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { type TUI, truncateToWidth } from "@earendil-works/pi-tui";
import {
	MASCOT_ROW_COUNT,
	MASCOT_WIDTH,
	mascotDesignName,
	mascotFrame,
	mascotFrameCount,
	randomDesign,
} from "./mascot.ts";

/** Left gutter before the mascot and the gap between mascot and text. */
const GUTTER = "  ";
const GAP = "  ";
/** Straight column where the identity block starts; exported so tests can assert alignment. */
export const HEADER_TEXT_COLUMN = GUTTER.length + MASCOT_WIDTH + GAP.length;
const MASCOT_INTERVAL_MS = 90;
const HINT = "/ commands · ! bash · ? help";

export type HeaderMeta = {
	model?: string;
	cwd?: string;
	thinkingLevel?: string;
};

function identityLines(meta: HeaderMeta, theme: Theme): string[] {
	const welcome = `${theme.bold("Welcome back!")}`;
	const model = meta.model ? theme.fg("accent", meta.model) : theme.fg("dim", "default model");
	const thinking = meta.thinkingLevel ? theme.fg("dim", ` · thinking ${meta.thinkingLevel}`) : "";
	const cwd = meta.cwd ? theme.fg("muted", meta.cwd) : "";
	const lines = [welcome, `${model}${thinking}`, cwd].filter((line) => line.length > 0);
	return lines;
}

/**
 * Header body at `width`: mascot column on the left, identity block on the right, hint last.
 * Rows are always `MASCOT_ROW_COUNT + 1` tall so the animation never changes the height.
 */
export function renderHeaderLines(
	width: number,
	theme: Theme,
	meta: HeaderMeta,
	frame = 0,
	design = 0,
): string[] {
	const mascot = mascotFrame(frame, theme, design);
	const text = identityLines(meta, theme);
	const rows: string[] = [];
	for (let row = 0; row < MASCOT_ROW_COUNT; row++) {
		const left = GUTTER + (mascot[row] ?? "");
		const right = text[row] ?? "";
		rows.push(truncateToWidth(`${left}${GAP}${right}`, width, "…"));
	}
	rows.push(truncateToWidth(`${GUTTER}${theme.fg("dim", HINT)}`, width, "…"));
	return rows;
}

type HeaderComponent = {
	render(width: number): string[];
	invalidate(): void;
	dispose(): void;
};

/**
 * Build the animated header component. The timer stops on the last frame and on `dispose()`,
 * so a settled header costs nothing per render.
 */
export function createHeaderComponent(
	tui: TUI,
	theme: Theme,
	meta: HeaderMeta,
	options: { animate: boolean; design?: number },
): HeaderComponent {
	// One design per session: picked here rather than per render so the intro cannot restart.
	const design = options.design ?? randomDesign();
	const frameCount = mascotFrameCount(design);
	let frame = 0;
	let timer: ReturnType<typeof setInterval> | undefined;
	let cached: string[] | undefined;
	let cachedWidth = -1;

	const invalidate = () => {
		cached = undefined;
	};

	const stop = () => {
		if (!timer) return;
		clearInterval(timer);
		timer = undefined;
	};

	const tick = () => {
		if (frame >= frameCount - 1) {
			stop();
			return;
		}
		frame += 1;
		invalidate();
		tui.requestRender();
	};

	if (options.animate && frameCount > 1) {
		timer = setInterval(tick, MASCOT_INTERVAL_MS);
		(timer as unknown as { unref?: () => void }).unref?.();
	}

	return {
		render(width: number): string[] {
			if (cached && cachedWidth === width) return cached;
			cached = renderHeaderLines(width, theme, meta, frame, design);
			cachedWidth = width;
			return cached;
		},
		invalidate,
		dispose: () => {
			stop();
			invalidate();
		},
	};
}
