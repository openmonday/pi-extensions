/**
 * Startup header: a pure, borderless, continuously animated panoramic Braille moon scene.
 *
 * No welcome copy, model line, cwd, or shortcut hints — the footer already surfaces session
 * metadata, leaving the full header width for the moon, stars, clouds, sea, and meteors.
 *
 * One design is picked at random per session and plays continuously via its own interval timer
 * until `dispose()`. When animations are off, it renders frame 0 once.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { type TUI, truncateToWidth } from "@earendil-works/pi-tui";
import {
	MASCOT_MAX_WIDTH,
	MASCOT_ROW_COUNT,
	mascotFrame,
	mascotFrameCount,
	randomDesign,
} from "./mascot.ts";

/** Frame cadence (~10 fps): smooth, fluid celestial motion with negligible CPU overhead. */
export const HEADER_INTERVAL_MS = 100;

/** Choose the panoramic scene width for a terminal of `width` columns. */
export function headerSceneWidth(width: number): number {
	if (width <= 0) return 0;
	if (width < 36) return width;
	return Math.min(MASCOT_MAX_WIDTH, width - 4);
}

/**
 * Header body at `width`: purely the centered panoramic Braille moon scene with no text.
 * Row count is always `MASCOT_ROW_COUNT` so the animation never shifts layout height.
 */
export function renderHeaderLines(
	width: number,
	theme: Theme,
	frame = 0,
	design = 0,
): string[] {
	const sceneWidth = headerSceneWidth(width);
	if (sceneWidth <= 0) return Array.from({ length: MASCOT_ROW_COUNT }, () => "");
	const leftPad = " ".repeat(Math.max(0, Math.floor((width - sceneWidth) / 2)));
	const mascot = mascotFrame(frame, theme, design, sceneWidth);
	const rows: string[] = [];
	for (let row = 0; row < MASCOT_ROW_COUNT; row++) {
		rows.push(truncateToWidth(`${leftPad}${mascot[row] ?? ""}`, width, ""));
	}
	return rows;
}

type HeaderComponent = {
	render(width: number): string[];
	invalidate(): void;
	dispose(): void;
};

/**
 * Build the continuously animated header component. The timer loops smoothly across every frame
 * of the chosen design and cleans up on `dispose()`.
 */
export function createHeaderComponent(
	tui: TUI,
	theme: Theme,
	options: { animate: boolean; design?: number; intervalMs?: number },
): HeaderComponent {
	const design = options.design ?? randomDesign();
	const frameCount = mascotFrameCount(design);
	const intervalMs = options.intervalMs ?? HEADER_INTERVAL_MS;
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
		frame = (frame + 1) % frameCount;
		invalidate();
		tui.requestRender();
	};

	if (options.animate && frameCount > 1) {
		timer = setInterval(tick, intervalMs);
		(timer as unknown as { unref?: () => void }).unref?.();
	}

	return {
		render(width: number): string[] {
			if (cached && cachedWidth === width) return cached;
			cached = renderHeaderLines(width, theme, frame, design);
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
