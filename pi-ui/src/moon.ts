/**
 * Braille moon: a lit sphere drawn at dot resolution, for the startup header.
 *
 * A Braille cell is 2x4 dots inside a terminal cell that is roughly 1x2, so one dot is very
 * nearly square. A round moon therefore needs equal radius in dot units on both axes — an
 * ellipse with `rx = r * 0.5` renders as a 2:1 vertical oval, which is what the first draft did.
 *
 * Shading is Lambertian against the sphere normal, so the terminator is the correct ellipse at
 * every phase, including the thin crescents a brightness threshold cannot produce. Dot density
 * carries brightness alongside colour, and the disc edge is dithered: an 8x8 Bayer matrix keyed
 * on absolute dot coordinates holds a clean limb, while a per-pixel hash fills the night side
 * with irregular earthshine speckle instead of a visible lattice.
 *
 * Colours come from the theme, so the mascot follows the user's palette instead of hardcoding
 * warm white. Every design settles on its last frame: the header plays the intro once, then
 * stops its timer.
 */

import { type Color, colorToRgb } from "@earendil-works/pi-tui";

// ── canvas ───────────────────────────────────────────────────────────────────
// 18 x 7 cells = 36 x 28 dots. The disc uses ~25 dots of diameter, leaving room for halo and
// stars at the sides. The header owns a whole line, so width is cheap and height is not.
export const MOON_CELLS_X = 18;
export const MOON_CELLS_Y = 7;
const PX_X = MOON_CELLS_X * 2; // 36
const PX_Y = MOON_CELLS_Y * 4; // 28
const CX = PX_X / 2;
const CY = PX_Y / 2;
const DISC_R = 12.4;

/** Dot bit for (dx, dy) inside a Braille cell. */
const DOTS = [
	[0x01, 0x08],
	[0x02, 0x10],
	[0x04, 0x20],
	[0x40, 0x80],
];

/** 8x8 Bayer matrix normalised to (0, 1), indexed by absolute dot coordinates. */
const BAYER = (() => {
	const base = [
		[0, 32, 8, 40, 2, 34, 10, 42],
		[48, 16, 56, 24, 50, 18, 58, 26],
		[12, 44, 4, 36, 14, 46, 6, 38],
		[60, 28, 52, 20, 62, 30, 54, 22],
		[3, 35, 11, 43, 1, 33, 9, 41],
		[51, 19, 59, 27, 49, 17, 57, 25],
		[15, 47, 7, 39, 13, 45, 5, 37],
		[63, 31, 55, 23, 61, 29, 53, 21],
	];
	return base.map((row) => row.map((value) => (value + 0.5) / 64));
})();

const bayer = (x: number, y: number): number => BAYER[y & 7]![x & 7]!;

// ── palette ──────────────────────────────────────────────────────────────────
/** RGB triple, 0-255. */
export type Rgb = readonly [number, number, number];

/**
 * The six colours a moon is drawn from, resolved from theme tokens by the caller.
 * `lit` is the sunlit regolith, `maria` the darker seas, `night` the earthshine limb,
 * `halo` the ring just outside the disc, `blood` the umbra during an eclipse, `star` the
 * twinkling glyphs.
 */
export type MoonRamp = {
	lit: Rgb;
	maria: Rgb;
	night: Rgb;
	halo: Rgb;
	blood: Rgb;
	star: Rgb;
};

/** Resolve theme colours into the RGB ramp the shader works in. */
export function rampFromColors(colors: {
	lit: Color;
	maria: Color;
	night: Color;
	halo: Color;
	blood: Color;
	star: Color;
}): MoonRamp {
	const rgb = (color: Color): Rgb => {
		const { r, g, b } = colorToRgb(color);
		return [r, g, b];
	};
	return {
		lit: rgb(colors.lit),
		maria: rgb(colors.maria),
		night: rgb(colors.night),
		halo: rgb(colors.halo),
		blood: rgb(colors.blood),
		star: rgb(colors.star),
	};
}

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const mix = (a: Rgb, b: Rgb, t: number): Rgb => {
	const k = clamp01(t);
	return [
		Math.round(a[0] + (b[0] - a[0]) * k),
		Math.round(a[1] + (b[1] - a[1]) * k),
		Math.round(a[2] + (b[2] - a[2]) * k),
	];
};

// ── surface ──────────────────────────────────────────────────────────────────
/** Deterministic hash in [0, 1). */
function hash2(x: number, y: number): number {
	const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
	return n - Math.floor(n);
}

/** Two-octave value noise: cheap maria texture without a texture table. */
function noise2(x: number, y: number): number {
	const xi = Math.floor(x);
	const yi = Math.floor(y);
	const xf = x - xi;
	const yf = y - yi;
	const u = xf * xf * (3 - 2 * xf);
	const v = yf * yf * (3 - 2 * yf);
	const a = hash2(xi, yi);
	const b = hash2(xi + 1, yi);
	const c = hash2(xi, yi + 1);
	const d = hash2(xi + 1, yi + 1);
	return lerp(lerp(a, b, u), lerp(c, d, u), v);
}

/** Broad maria, as [x, y, radius, depth] on the unit disc. */
const MARIA_PATCHES: readonly (readonly [number, number, number, number])[] = [
	[-0.26, -0.34, 0.44, 0.42],
	[0.34, -0.02, 0.38, 0.34],
	[-0.12, 0.42, 0.34, 0.3],
	[0.06, -0.58, 0.24, 0.24],
];

/** Small bright-rimmed craters, as [x, y, radius] on the unit disc. */
const CRATERS: readonly (readonly [number, number, number])[] = [
	[-0.56, 0.12, 0.15],
	[0.14, 0.3, 0.11],
	[0.42, -0.44, 0.1],
	[-0.2, 0.66, 0.09],
	[0.6, 0.36, 0.08],
	[-0.44, -0.6, 0.08],
	[0.28, 0.62, 0.07],
];

/**
 * Surface albedo at a point on the disc, roughly 0.5-1.15. Maria are broad and smooth; each
 * crater is a dark bowl with a lit rim, which is what makes the surface read as relief rather
 * than as stains.
 */
function albedo(nx: number, ny: number): number {
	let value = 1;
	for (const [mx, my, mr, depth] of MARIA_PATCHES) {
		const d = Math.hypot(nx - mx, ny - my) / mr;
		if (d < 1) value -= depth * (1 - d * d) ** 1.5;
	}
	value *= 0.93 + 0.14 * noise2(nx * 7 + 11, ny * 7 + 5);
	for (const [cx, cy, cr] of CRATERS) {
		const d = Math.hypot(nx - cx, ny - cy) / cr;
		if (d < 1.6) {
			if (d < 1) value *= 1 - 0.34 * (1 - d * d);
			value *= 1 + 0.2 * Math.exp(-(((d - 1.05) / 0.28) ** 2));
		}
	}
	return value;
}

// ── shaders ──────────────────────────────────────────────────────────────────
/** One shaded pixel: `alpha` is dot coverage in 0-1, `grain` picks hash dithering over Bayer. */
type Pixel = { color: Rgb; alpha: number; grain?: boolean };

type Shader = (x: number, y: number) => Pixel | null;

/**
 * The moon itself. `phase` is the sun angle: 0 = new, PI/2 = half, PI = full. The light vector
 * is `(sin phase, 0, -cos phase)` and each pixel gets `max(0, N · L)` against the sphere normal.
 */
function drawMoon(options: {
	cx: number;
	cy: number;
	r: number;
	phase: number;
	ramp: MoonRamp;
	shadow?: { x: number; y: number; r: number };
}): Shader {
	const { cx, cy, r, phase, ramp, shadow } = options;
	const lx = Math.sin(phase);
	const lz = -Math.cos(phase);
	return (x, y) => {
		const nx = (x + 0.5 - cx) / r;
		const ny = (y + 0.5 - cy) / r;
		const d = Math.hypot(nx, ny);
		// Analytic coverage of the disc edge, in dot widths: 1 inside, 0 one dot outside.
		const edge = clamp01(0.5 + (1 - d) * r);
		if (edge <= 0) return null;

		const nz = Math.sqrt(Math.max(0, 1 - d * d));
		const lambert = Math.max(0, nx * lx + nz * lz);

		// Light limb darkening only: a real moon disc is nearly uniformly bright to the naked eye,
		// so a strong `nz` ramp reads as a dim sphere instead of a glowing disc.
		const surface = albedo(nx, ny);
		const shade = (0.02 + 0.98 * lambert ** 0.55) * (0.84 + 0.16 * nz ** 0.35);
		const lit = shade * surface;

		let color = mix(ramp.night, ramp.lit, clamp01(shade * 2.6));
		if (shade > 0.04) color = mix(color, ramp.maria, clamp01((1 - surface) * shade * 1.3));

		// The terminator ramp is compressed (`lambert ** 0.35`) so the sunlit side goes solid
		// within a dot or two of the edge; a linear ramp leaves a crescent as lone dots. The
		// night side keeps a flat, low, uniform coverage: that dithered silhouette is what keeps
		// the moon round at thin phases.
		const day = clamp01(lambert ** 0.35 * 2.6);
		const night = 0.26;
		const alpha = Math.max(day, night);

		if (shadow) {
			const sd = Math.hypot(x + 0.5 - shadow.x, y + 0.5 - shadow.y) / shadow.r;
			if (sd < 1) {
				const umbra = (1 - sd ** 2) ** 0.55;
				color = mix(color, ramp.blood, umbra * 0.92);
			}
		}

		return { color, alpha: alpha * edge, grain: day < night };
	};
}

/** Ring of light just outside the disc. */
function drawHalo(options: { cx: number; cy: number; r: number; strength: number; ramp: MoonRamp }): Shader {
	const { cx, cy, r, strength, ramp } = options;
	return (x, y) => {
		const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / r;
		if (d <= 1 || d > 1.55) return null;
		const t = (1 - (d - 1) / 0.55) ** 1.8 * strength;
		if (t < 0.05) return null;
		return { color: mix(ramp.night, ramp.halo, t), alpha: t };
	};
}

/** Earlier shaders win, so the moon is never overdrawn by the sea or the halo. */
const compose =
	(shaders: readonly Shader[]): Shader =>
	(x, y) => {
		for (const shader of shaders) {
			const hit = shader(x, y);
			if (hit) return hit;
		}
		return null;
	};

// ── braille raster ───────────────────────────────────────────────────────────
/**
 * Rasterise a shader into `MOON_CELLS_X` x `MOON_CELLS_Y` Braille cells. `style` paints one
 * glyph, keeping all colour handling on the caller's side of the theme API.
 */
function toBraille(shade: Shader, style: (glyph: string, rgb: Rgb) => string): string[] {
	const rows: string[] = [];
	for (let cy = 0; cy < MOON_CELLS_Y; cy++) {
		let line = "";
		for (let cx = 0; cx < MOON_CELLS_X; cx++) {
			let bits = 0;
			let weight = 0;
			let red = 0;
			let green = 0;
			let blue = 0;
			for (let dy = 0; dy < 4; dy++) {
				for (let dx = 0; dx < 2; dx++) {
					const x = cx * 2 + dx;
					const y = cy * 4 + dy;
					const hit = shade(x, y);
					if (!hit) continue;
					const coverage = clamp01(hit.alpha);
					if (coverage <= 0) continue;
					if (coverage < 1 && coverage < (hit.grain ? hash2(x, y) : bayer(x, y))) continue;
					bits |= DOTS[dy]![dx]!;
					red += hit.color[0];
					green += hit.color[1];
					blue += hit.color[2];
					weight += 1;
				}
			}
			if (!bits) {
				line += " ";
				continue;
			}
			const color: Rgb = [
				Math.round(red / weight),
				Math.round(green / weight),
				Math.round(blue / weight),
			];
			line += style(String.fromCharCode(0x2800 + bits), color);
		}
		rows.push(line);
	}
	return rows;
}

// ── stars ────────────────────────────────────────────────────────────────────
/** [cellX, cellY, seed]: placed in the margins the disc leaves free. */
const STARS: readonly (readonly [number, number, number])[] = [
	[0, 1, 0],
	[1, 5, 1],
	[17, 0, 2],
	[16, 3, 3],
	[17, 6, 4],
	[1, 0, 5],
	[15, 6, 6],
	[0, 6, 7],
	[17, 2, 8],
	[2, 3, 9],
];

/** Dimmest first: a star climbs the ladder as it brightens. */
const STAR_GLYPHS = ["·", "∙", "•", "✦", "•", "∙"] as const;

/**
 * Twinkle period in frames, before the per-star jitter below. Deliberately long: the stars should
 * drift, not blink. Each star also gets its own multiplier and phase, so they never pulse in
 * unison — a shared period reads as a metronome once you watch it for a few seconds.
 */
const TWINKLE_PERIOD = 150;

/**
 * Stars live as glyphs on top of an otherwise empty cell.
 *
 * Brightness follows a raised cosine rather than a triangle wave, so a star spends most of its
 * cycle near one end instead of sweeping linearly; combined with the long period, each star looks
 * like it slowly settles and then slowly comes back.
 */
function starLayer(
	frame: number,
	count: number,
	ramp: MoonRamp,
	settle = 0,
): Map<string, { glyph: string; rgb: Rgb }> {
	const cells = new Map<string, { glyph: string; rgb: Rgb }>();
	for (const [x, y, seed] of STARS.slice(0, count)) {
		const period = TWINKLE_PERIOD * (1 + ((seed * 37) % 11) / 22); // 1.0x - 1.5x
		const phase = (frame / period + seed * 0.37) % 1;
		// 0 at the trough, 1 at the crest, with the crest broad and the trough narrow.
		const swell = 0.5 + 0.5 * Math.cos(phase * Math.PI * 2);
		// The intro converges on a steady sky: `settle` fades each star to its own resting
		// brightness, so the frame the header stops on has every star lit and none mid-fade.
		const resting = 0.62 + ((seed * 13) % 7) / 22;
		const peak = lerp(swell, resting, settle);
		if (peak < 0.18) continue;
		const glyph = STAR_GLYPHS[Math.min(STAR_GLYPHS.length - 1, Math.max(0, Math.round((1 - peak) * 5)))]!;
		cells.set(`${y},${x}`, { glyph, rgb: mix(ramp.night, ramp.star, peak ** 0.7) });
	}
	return cells;
}

/**
 * Merge glyph overlays into rendered rows. Rows hold SGR escapes, so the target column is found
 * by scanning past them, and only a blank cell is ever painted over.
 */
function overlay(rows: readonly string[], stars: Map<string, { glyph: string; rgb: Rgb }>,
	style: (glyph: string, rgb: Rgb) => string): string[] {
	const out = [...rows];
	for (const [key, star] of stars) {
		const [row, col] = key.split(",").map(Number) as [number, number];
		const line = out[row];
		if (!line) continue;
		let index = 0;
		let width = 0;
		let found = true;
		while (width < col) {
			if (index >= line.length) {
				found = false;
				break;
			}
			if (line[index] === "\u001b" && line[index + 1] === "[") {
				const end = line.indexOf("m", index);
				if (end < 0) {
					found = false;
					break;
				}
				index = end + 1;
				continue;
			}
			width += 1;
			index += 1;
		}
		if (!found || line[index] !== " ") continue;
		out[row] = `${line.slice(0, index)}${style(star.glyph, star.rgb)}${line.slice(index + 1)}`;
	}
	return out;
}

// ── designs ──────────────────────────────────────────────────────────────────
const easeOut = (t: number): number => 1 - (1 - clamp01(t)) ** 3;

/** A design renders one frame of the intro; the last frame is the settled pose. */
export type MoonDesign = {
	/** Shown when the design is picked: English only, the header is not a help panel. */
	name: string;
	/** Frames in the intro. The header stops once this many have played. */
	frames: number;
	draw: (frame: number, ramp: MoonRamp) => Shader;
};

const designs: readonly MoonDesign[] = [
	{
		name: "Waxing",
		frames: 30,
		draw(frame, ramp) {
			const progress = easeOut((frame + 1) / 30);
			return compose([
				drawMoon({ cx: CX, cy: CY, r: DISC_R, phase: Math.PI * (0.18 + 0.82 * progress), ramp }),
			]);
		},
	},
	{
		name: "Halo",
		frames: 26,
		draw(frame, ramp) {
			// The pulse decays so the last frame is a still, softly glowing full moon.
			const decay = 1 - easeOut((frame + 1) / 26);
			const pulse = 0.62 + 0.38 * Math.sin(frame / 6) * decay;
			const r = DISC_R - 0.8;
			return compose([
				drawMoon({ cx: CX, cy: CY, r, phase: Math.PI * 0.94, ramp }),
				drawHalo({ cx: CX, cy: CY, r, strength: pulse, ramp }),
			]);
		},
	},
	{
		name: "Moonrise",
		frames: 28,
		draw(frame, ramp) {
			const rise = easeOut((frame + 1) / 28);
			const horizon = PX_Y - 7;
			const moonY = horizon + 9 - rise * 17;
			const moon = drawMoon({ cx: CX, cy: moonY, r: 8.6, phase: Math.PI * 0.72, ramp });
			const sea: Shader = (x, y) => {
				if (y < horizon) return null;
				const row = y - horizon;
				if (row === 0) return null;
				const ripple = Math.sin(x * 0.7 + row * 2.1 - frame * 0.55);
				// The reflection narrows as it recedes and breaks into dashes, never a solid band.
				const span = 9 - row * 1.1;
				if (Math.abs(x + 0.5 - CX) < span && rise > 0.3 && ripple > 0.1) {
					return { color: mix(ramp.halo, ramp.lit, 0.4 + ripple * 0.45), alpha: 0.5 + ripple * 0.45 };
				}
				return ripple > 0.72
					? { color: mix(ramp.night, ramp.halo, ripple), alpha: (ripple - 0.72) * 3 }
					: null;
			};
			return compose([moon, sea]);
		},
	},
	{
		name: "Eclipse",
		frames: 40,
		draw(frame, ramp) {
			const progress = (frame + 1) / 40;
			const r = DISC_R - 0.6;
			return compose([
				drawMoon({
					cx: CX,
					cy: CY,
					r,
					phase: Math.PI * 0.88,
					ramp,
					shadow: { x: -14 + easeOut(progress) * 64, y: CY - 1, r: 16 },
				}),
				drawHalo({ cx: CX, cy: CY, r, strength: 0.3, ramp }),
			]);
		},
	},
	{
		name: "Phases",
		frames: 44,
		draw(frame, ramp) {
			// A lunation is a full cosine of the sun angle: 0 = new, PI = full. Sweeping only to
			// 2PI/3 stops at phase 0.75*PI, a waxing gibbous, so the frame the header holds is a
			// moon rather than the empty disc a full cycle would settle on.
			const sweep = ((frame + 1) / 44) * ((2 * Math.PI) / 3);
			const phase = Math.PI * (0.5 - 0.5 * Math.cos(sweep));
			return compose([drawMoon({ cx: CX, cy: CY, r: DISC_R, phase, ramp })]);
		},
	},
];

/** Number of designs the header can pick from. */
export const MOON_DESIGN_COUNT = designs.length;
/** Longest intro, so the header timer has one bound for every design. */
export const MOON_MAX_FRAMES = Math.max(...designs.map((design) => design.frames));

/** Design name, for tests and diagnostics. */
export function moonDesignName(design: number): string {
	return designs[((design % designs.length) + designs.length) % designs.length]!.name;
}

/** Frames in a design's intro. */
export function moonFrameCount(design: number): number {
	return designs[((design % designs.length) + designs.length) % designs.length]!.frames;
}

/**
 * Render one frame of a design as `MOON_CELLS_Y` rows, each `MOON_CELLS_X` visible columns.
 * Past the intro the last frame repeats, so a stopped timer and a running one agree.
 */
export function renderMoon(
	design: number,
	frame: number,
	ramp: MoonRamp,
	style: (glyph: string, rgb: Rgb) => string,
	starCount = STARS.length,
): string[] {
	const chosen = designs[((design % designs.length) + designs.length) % designs.length]!;
	const local = Math.max(0, Math.min(chosen.frames - 1, frame));
	const shade = chosen.draw(local, ramp);
	// Twinkle only during the intro; the last frame is the one the header holds forever.
	const settle = easeOut(0.4 + 0.6 * (local / Math.max(1, chosen.frames - 1)));
	return overlay(toBraille(shade, style), starLayer(local, starCount, ramp, settle), style);
}
