/**
 * Mascot for the startup header: a panoramic animated Braille moon, drawn from theme colours.
 *
 * The header picks one design per session and loops its animation continuously across the
 * available header width. The artwork itself lives in `moon.ts`; this module is the theme-facing
 * adapter.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Color, mixColors, rgbColor } from "@earendil-works/pi-tui";
import {
	MOON_CELLS_X,
	MOON_CELLS_Y,
	MOON_DESIGN_COUNT,
	MOON_MAX_CELLS_X,
	MOON_MAX_FRAMES,
	MOON_MIN_CELLS_X,
	type MoonRamp,
	type Rgb,
	moonDesignName,
	moonFrameCount,
	rampFromColors,
	renderMoon,
} from "./moon.ts";

/** Default visible columns per row when no terminal width is supplied. */
export const MASCOT_WIDTH = MOON_CELLS_X;
/** Minimum and maximum panoramic widths used by the responsive header. */
export const MASCOT_MIN_WIDTH = MOON_MIN_CELLS_X;
export const MASCOT_MAX_WIDTH = MOON_MAX_CELLS_X;
/** Rows the mascot occupies; constant across every design, frame, and width. */
export const MASCOT_ROW_COUNT = MOON_CELLS_Y;
/** Longest loop length across all designs. */
export const MASCOT_FRAME_COUNT = MOON_MAX_FRAMES;
/** Designs the header chooses between. */
export const MASCOT_DESIGN_COUNT = MOON_DESIGN_COUNT;

/** Paint one glyph: the header supplies theme-aware colour, the raster supplies the glyph. */
export type MascotPaint = (glyph: string, rgb: Rgb) => string;

/** Blend two theme colours in sRGB and keep the result a concrete `Color`. */
function blend(a: Color, b: Color, amount: number): Color {
	const mixed = mixColors(a, b, amount, "srgb") as { r?: number; g?: number; b?: number };
	if (typeof mixed.r === "number" && typeof mixed.g === "number" && typeof mixed.b === "number") {
		return rgbColor(mixed.r, mixed.g, mixed.b);
	}
	// Indexed or oklch result (256-colour terminals): fall back to whichever pole is closer.
	return amount < 0.5 ? a : b;
}

/**
 * The moon's palette, hung off tokens the theme already defines.
 *
 * `warning` is the warm sunlit regolith in most themes, so the lit face blends it toward `text`;
 * maria are the same colour pulled toward `dim`, and the night limb sits on `dim`.
 */
export function moonRamp(theme: Theme): MoonRamp {
	const colors = theme.colors;
	return rampFromColors({
		lit: blend(colors.warning, colors.text, 0.72),
		maria: blend(colors.warning, colors.dim, 0.34),
		night: blend(colors.dim, colors.borderMuted, 0.3),
		halo: colors.accent,
		blood: blend(colors.error, colors.warning, 0.28),
		star: blend(colors.text, colors.accent, 0.12),
	});
}

/** Theme-aware glyph painter: truecolor where the terminal supports it, 256-colour otherwise. */
export function paintFor(theme: Theme): MascotPaint {
	return (glyph, rgb) => theme.style(glyph, { fg: rgbColor(rgb[0], rgb[1], rgb[2]) });
}

/** Render one frame of one design as `MASCOT_ROW_COUNT` rows of `width` (default `MASCOT_WIDTH`) columns. */
export function mascotFrame(frame: number, theme: Theme, design = 0, width = MASCOT_WIDTH): string[] {
	return renderMoon(design, frame, moonRamp(theme), paintFor(theme), { width });
}

/** Static hero frame, used when animations are off and by tests. */
export function mascotLines(theme: Theme, design = 0, width = MASCOT_WIDTH): string[] {
	return mascotFrame(0, theme, design, width);
}

/** Loop length of a design, in frames. */
export function mascotFrameCount(design = 0): number {
	return moonFrameCount(design);
}

/** Name of a design, for previews and tests. */
export function mascotDesignName(design = 0): string {
	return moonDesignName(design);
}

/** Pick a design at random. `random` is injectable so tests stay deterministic. */
export function randomDesign(random: () => number = Math.random): number {
	return Math.floor(random() * MASCOT_DESIGN_COUNT) % MASCOT_DESIGN_COUNT;
}
