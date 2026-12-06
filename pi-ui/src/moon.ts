/**
 * Panoramic Braille moon scenes for the startup header.
 *
 * A Braille cell is 2x4 dots inside a terminal cell that is roughly 1x2, so one dot is very
 * nearly square. A round moon therefore uses equal radius in dot units on both axes.
 *
 * Shading is Lambertian against the sphere normal, so the terminator is the exact ellipse at
 * every phase, including thin crescents. Dot density carries brightness alongside colour, using
 * an 8x8 Bayer matrix for a clean limb and a deterministic hash for irregular earthshine grain.
 *
 * Every design is a seamless, continuously looping celestial animation that adapts to the
 * available header width, using theme-derived colours so it harmonises with both light and dark
 * terminals.
 */

import { type Color, colorToRgb } from "@earendil-works/pi-tui";

// ── canvas ───────────────────────────────────────────────────────────────────
/** Default panoramic width in terminal cells when callers do not pass a terminal width. */
export const MOON_CELLS_X = 64;
/** Narrowest panoramic canvas before callers fall back to raw width clamping. */
export const MOON_MIN_CELLS_X = 18;
/** Widest panoramic canvas used by the header on large terminals. */
export const MOON_MAX_CELLS_X = 88;
/** Fixed height in terminal cells (12 rows = 48 vertical Braille dots). */
export const MOON_CELLS_Y = 12;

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

const TAU = Math.PI * 2;

// ── palette ──────────────────────────────────────────────────────────────────
/** RGB triple, 0-255. */
export type Rgb = readonly [number, number, number];

/**
 * The six colours a moon scene is drawn from, resolved from theme tokens by the caller.
 * `lit` is the sunlit regolith, `maria` the darker seas, `night` the earthshine limb,
 * `halo` the outer glow, `blood` the umbra during an eclipse, `star` the twinkling glyphs.
 */
export type MoonRamp = {
	lit: Rgb;
	maria: Rgb;
	night: Rgb;
	halo: Rgb;
	blood: Rgb;
	star: Rgb;
};

/** Resolve theme colours into the RGB ramp the shaders work in. */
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
const smoothstep = (edge0: number, edge1: number, x: number): number => {
	const t = clamp01((x - edge0) / (edge1 - edge0));
	return t * t * (3 - 2 * t);
};
const mix = (a: Rgb, b: Rgb, t: number): Rgb => {
	const k = clamp01(t);
	return [
		Math.round(a[0] + (b[0] - a[0]) * k),
		Math.round(a[1] + (b[1] - a[1]) * k),
		Math.round(a[2] + (b[2] - a[2]) * k),
	];
};

// ── noise & lunar surface ────────────────────────────────────────────────────
/** Fast integer hash in [0, 1): avoids trig in hot dot loops. */
function hash2(x: number, y: number): number {
	let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263)) | 0;
	h = Math.imul(h ^ (h >>> 13), 1274126177);
	return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Smooth 2D value noise. */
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

/** Periodic 2D value noise along X so drifting clouds wrap seamlessly across a loop. */
function periodicNoise2(x: number, y: number, periodX: number): number {
	const xi = Math.floor(x);
	const yi = Math.floor(y);
	const xf = x - xi;
	const yf = y - yi;
	const u = xf * xf * (3 - 2 * xf);
	const v = yf * yf * (3 - 2 * yf);
	const x0 = ((xi % periodX) + periodX) % periodX;
	const x1 = (x0 + 1) % periodX;
	const a = hash2(x0, yi);
	const b = hash2(x1, yi);
	const c = hash2(x0, yi + 1);
	const d = hash2(x1, yi + 1);
	return lerp(lerp(a, b, u), lerp(c, d, u), v);
}

/** Broad maria, as [x, y, radius, depth] on the unit disc. */
const MARIA_PATCHES: readonly (readonly [number, number, number, number])[] = [
	[-0.26, -0.32, 0.44, 0.44],
	[0.32, -0.04, 0.38, 0.36],
	[-0.14, 0.42, 0.34, 0.32],
	[0.08, -0.56, 0.25, 0.26],
	[-0.52, -0.05, 0.22, 0.24],
];

/** Bright-rimmed craters, as [x, y, radius] on the unit disc. */
const CRATERS: readonly (readonly [number, number, number])[] = [
	[-0.54, 0.14, 0.15],
	[0.14, 0.28, 0.12],
	[0.42, -0.42, 0.11],
	[-0.2, 0.64, 0.095],
	[0.58, 0.34, 0.085],
	[-0.42, -0.58, 0.085],
	[0.28, 0.6, 0.075],
	[-0.04, -0.08, 0.07],
	[0.52, -0.14, 0.065],
];

/**
 * Surface albedo at a point on the lunar disc (~0.5-1.18). Maria form dark smooth basins; craters
 * pair a dark bowl with a bright rim so the surface reads as sculpted relief.
 */
function albedo(nx: number, ny: number): number {
	let value = 1;
	for (const [mx, my, mr, depth] of MARIA_PATCHES) {
		const dx = nx - mx;
		const dy = ny - my;
		const d2 = (dx * dx + dy * dy) / (mr * mr);
		if (d2 < 1) value -= depth * (1 - d2) ** 1.5;
	}
	value *= 0.92 + 0.16 * noise2(nx * 7 + 11, ny * 7 + 5);
	for (const [cx, cy, cr] of CRATERS) {
		const d = Math.hypot(nx - cx, ny - cy) / cr;
		if (d < 1.6) {
			if (d < 1) value *= 1 - 0.36 * (1 - d * d);
			value *= 1 + 0.22 * Math.exp(-(((d - 1.05) / 0.26) ** 2));
		}
	}
	return value;
}

// ── shaders ──────────────────────────────────────────────────────────────────
/** One shaded dot: `alpha` is coverage in 0-1, `grain` picks hash dithering over Bayer. */
type Pixel = { color: Rgb; alpha: number; grain?: boolean };
type Shader = (x: number, y: number) => Pixel | null;

type SceneMetrics = {
	cellsX: number;
	cellsY: number;
	pxX: number;
	pxY: number;
	cx: number;
	cy: number;
	discR: number;
};

function metricsFor(cellsX: number, cellsY: number): SceneMetrics {
	const pxX = cellsX * 2;
	const pxY = cellsY * 4;
	return {
		cellsX,
		cellsY,
		pxX,
		pxY,
		cx: pxX / 2,
		cy: pxY / 2,
		// Radius 0.34*pxY leaves comfortable vertical headroom for the full circular halo without
		// clipping into flat bands on the top or bottom row.
		discR: Math.min(pxY * 0.34, pxX * 0.34),
	};
}

/**
 * Lit lunar sphere with optional libration (`shiftX`, `shiftY`) and eclipse shadow.
 * `phase` is the sun angle: 0 = new, PI/2 = half, PI = full, 3PI/2 = waning half.
 */
function drawMoon(options: {
	cx: number;
	cy: number;
	r: number;
	phase: number;
	ramp: MoonRamp;
	shiftX?: number;
	shiftY?: number;
	shadow?: { x: number; y: number; r: number };
}): Shader {
	const { cx, cy, r, phase, ramp, shadow } = options;
	const shiftX = options.shiftX ?? 0;
	const shiftY = options.shiftY ?? 0;
	const lx = Math.sin(phase);
	const lz = -Math.cos(phase);
	const bound = r + 1.5;

	return (x, y) => {
		const rx = x + 0.5 - cx;
		const ry = y + 0.5 - cy;
		if (rx < -bound || rx > bound || ry < -bound || ry > bound) return null;

		const nx = rx / r;
		const ny = ry / r;
		const d2 = nx * nx + ny * ny;
		const d = Math.sqrt(d2);
		const edge = clamp01(0.5 + (1 - d) * r);
		if (edge <= 0) return null;

		const nz = Math.sqrt(Math.max(0, 1 - d2));
		const lambert = Math.max(0, nx * lx + nz * lz);

		const surface = albedo(nx + shiftX, ny + shiftY);
		const shade = (0.02 + 0.98 * lambert ** 0.55) * (0.85 + 0.15 * nz ** 0.35);

		let color = mix(ramp.night, ramp.lit, clamp01(shade * 2.6));
		if (shade > 0.04) color = mix(color, ramp.maria, clamp01((1 - surface) * shade * 1.35));

		const day = clamp01(lambert ** 0.35 * 2.6);
		const night = 0.24;
		let alpha = Math.max(day, night);

		if (shadow) {
			const sd = Math.hypot(x + 0.5 - shadow.x, y + 0.5 - shadow.y) / shadow.r;
			if (sd < 1.12) {
				if (sd < 1) {
					const umbra = (1 - sd * sd) ** 0.55;
					color = mix(color, ramp.blood, umbra * 0.94);
					// Deepen dot coverage subtly inside totality while preserving a copper silhouette.
					alpha *= 1 - umbra * 0.28;
				} else {
					// Narrow diamond-ring / sunlit rim flare right at the shadow edge.
					const rim = 1 - (sd - 1) / 0.12;
					color = mix(color, ramp.lit, rim * 0.55);
				}
			}
		}

		return { color, alpha: alpha * edge, grain: day < night };
	};
}

/** Soft radial glow outside the lunar disc. */
function drawHalo(options: {
	cx: number;
	cy: number;
	r: number;
	strength: number;
	ramp: MoonRamp;
	spread?: number;
	tint?: Rgb;
}): Shader {
	const { cx, cy, r, strength, ramp } = options;
	const spread = options.spread ?? 0.44;
	const tint = options.tint ?? ramp.halo;
	const maxD = 1 + spread;
	const bound = r * maxD + 1;
	if (strength <= 0.02) return () => null;

	return (x, y) => {
		const rx = x + 0.5 - cx;
		const ry = y + 0.5 - cy;
		if (rx < -bound || rx > bound || ry < -bound || ry > bound) return null;
		const d = Math.hypot(rx, ry) / r;
		if (d <= 1 || d > maxD) return null;
		const t = (1 - (d - 1) / spread) ** 2.0 * strength;
		if (t < 0.04) return null;
		return { color: mix(ramp.night, tint, t), alpha: t };
	};
}

/**
 * Periodic shooting star streaking across the panoramic sky.
 * `progress` is in [0, 1] during the meteor's active flight window; outside that it renders nothing.
 */
function drawMeteor(options: {
	startX: number;
	startY: number;
	dx: number;
	dy: number;
	length: number;
	progress: number;
	ramp: MoonRamp;
}): Shader {
	const { startX, startY, dx, dy, length, progress, ramp } = options;
	if (progress <= 0 || progress >= 1) return () => null;

	const dist = Math.hypot(dx, dy);
	if (dist < 1) return () => null;
	const ux = dx / dist;
	const uy = dy / dist;
	const headX = startX + dx * progress;
	const headY = startY + dy * progress;
	const tailX = headX - ux * length;
	const tailY = headY - uy * length;
	const envelope = Math.sin(progress * Math.PI); // Smooth fade in & fade out.

	const minX = Math.min(headX, tailX) - 2.5;
	const maxX = Math.max(headX, tailX) + 2.5;
	const minY = Math.min(headY, tailY) - 2.5;
	const maxY = Math.max(headY, tailY) + 2.5;

	return (x, y) => {
		const px = x + 0.5;
		const py = y + 0.5;
		if (px < minX || px > maxX || py < minY || py > maxY) return null;
		// Projection behind the meteor head along its velocity vector.
		const vx = headX - px;
		const vy = headY - py;
		const along = vx * ux + vy * uy;
		if (along < -1.2 || along > length) return null;
		const perp = Math.abs(vx * -uy + vy * ux);
		const radius = along < 0 ? 1.15 : lerp(1.15, 0.35, along / length);
		if (perp > radius) return null;

		const taper = along < 0 ? 1 - Math.abs(along) / 1.2 : (1 - along / length) ** 1.5;
		const core = 1 - perp / radius;
		const intensity = clamp01(taper * core * envelope * 1.35);
		if (intensity < 0.08) return null;
		const color = along < 2.2 ? mix(ramp.halo, ramp.lit, clamp01(intensity * 1.2)) : mix(ramp.night, ramp.halo, intensity);
		return { color, alpha: intensity, grain: along > 3 };
	};
}

/**
 * Orbiting comet with a bright head and curved trailing stardust tail.
 */
function drawComet(options: {
	cx: number;
	cy: number;
	rx: number;
	ry: number;
	tilt: number;
	theta: number;
	ramp: MoonRamp;
}): Shader {
	const { cx, cy, rx, ry, tilt, theta, ramp } = options;
	const cosT = Math.cos(tilt);
	const sinT = Math.sin(tilt);

	const pointAt = (angle: number) => {
		const lx = Math.cos(angle) * rx;
		const ly = Math.sin(angle) * ry;
		return {
			x: cx + lx * cosT - ly * sinT,
			y: cy + lx * sinT + ly * cosT,
			depth: Math.sin(angle), // > 0 in front of moon, <= 0 behind moon
		};
	};

	const samples = 18;
	const trail: Array<{ x: number; y: number; t: number; radius: number }> = [];
	let minX = Infinity;
	let maxX = -Infinity;
	let minY = Infinity;
	let maxY = -Infinity;
	for (let i = 0; i < samples; i++) {
		const t = i / (samples - 1);
		const p = pointAt(theta - t * 0.78);
		const depthScale = 0.72 + 0.28 * (0.5 + 0.5 * p.depth);
		const radius = lerp(2.7, 0.7, t) * depthScale;
		trail.push({ x: p.x, y: p.y, t, radius });
		minX = Math.min(minX, p.x - radius - 1);
		maxX = Math.max(maxX, p.x + radius + 1);
		minY = Math.min(minY, p.y - radius - 1);
		maxY = Math.max(maxY, p.y + radius + 1);
	}

	return (x, y) => {
		const px = x + 0.5;
		const py = y + 0.5;
		if (px < minX || px > maxX || py < minY || py > maxY) return null;

		let bestAlpha = 0;
		let bestT = 1;
		for (const node of trail) {
			const d = Math.hypot(px - node.x, py - node.y);
			if (d >= node.radius) continue;
			const local = (1 - d / node.radius) * (1 - node.t * 0.82);
			if (local > bestAlpha) {
				bestAlpha = local;
				bestT = node.t;
			}
		}
		if (bestAlpha < 0.08) return null;
		const color = bestT < 0.18 ? mix(ramp.halo, ramp.lit, 0.85) : mix(ramp.night, ramp.halo, 1 - bestT * 0.65);
		return { color, alpha: clamp01(bestAlpha * 1.25), grain: bestT > 0.25 };
	};
}

/** Earlier shaders win unless a translucent layer blends on top (see `blendOver`). */
const compose =
	(shaders: readonly Shader[]): Shader =>
	(x, y) => {
		for (const shader of shaders) {
			const hit = shader(x, y);
			if (hit) return hit;
		}
		return null;
	};

/** Composite a translucent foreground layer (like drifting clouds) softly over a background shader. */
function blendOver(foreground: Shader, background: Shader): Shader {
	return (x, y) => {
		const fg = foreground(x, y);
		const bg = background(x, y);
		if (!fg) return bg;
		if (!bg) return fg;
		const k = clamp01(fg.alpha);
		return {
			color: mix(bg.color, fg.color, k * 0.78),
			alpha: clamp01(Math.max(bg.alpha * (1 - k * 0.45), fg.alpha)),
			grain: fg.alpha > 0.45 ? fg.grain : bg.grain,
		};
	};
}

// ── braille raster ───────────────────────────────────────────────────────────
/**
 * Rasterise a shader into `cellsX` x `cellsY` Braille cells. `style` paints one glyph, keeping
 * all colour handling on the caller's side of the theme API.
 */
function toBraille(
	cellsX: number,
	cellsY: number,
	shade: Shader,
	style: (glyph: string, rgb: Rgb) => string,
): string[] {
	const rows: string[] = [];
	for (let cy = 0; cy < cellsY; cy++) {
		let line = "";
		for (let cx = 0; cx < cellsX; cx++) {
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

// ── panoramic twinkling starfield ────────────────────────────────────────────
/** Ordered from dimmest pinpoint to brightest sparkle. */
const STAR_GLYPHS = ["·", "∙", "•", "✧", "✦"] as const;

type StarSpec = { col: number; row: number; seed: number; cycles: number; phase: number };

/**
 * Build a well-distributed deterministic starfield for any `(cellsX, cellsY)` sky.
 * Every star's twinkle frequency is an integer number of cycles per design loop, so stars
 * twinkle asynchronously and wrap seamlessly forever.
 */
function generateStars(cellsX: number, cellsY: number, skyRows: number, maxStars?: number): StarSpec[] {
	const target = maxStars ?? Math.max(8, Math.min(44, Math.round(cellsX * skyRows * 0.042)));
	const stars: StarSpec[] = [];
	const maxRow = Math.min(cellsY, skyRows);
	// Golden-ratio quasi-random sequence spreads stars evenly without grid artefacts.
	const phiX = 0.61803398875;
	const phiY = 0.38196601125;
	for (let i = 0; i < target * 5 && stars.length < target; i++) {
		const col = Math.floor(((i * phiX + 0.13) % 1) * cellsX);
		const row = Math.floor(((i * phiY + 0.29 + hash2(i, 19) * 0.17) % 1) * maxRow);
		if (col < 0 || col >= cellsX || row < 0 || row >= maxRow) continue;
		// Keep a small clear radius around every star so glyphs never collide into awkward pairs.
		if (stars.some((s) => Math.abs(s.col - col) <= 2 && Math.abs(s.row - row) <= 1)) continue;
		stars.push({
			col,
			row,
			seed: i,
			cycles: 1 + (i % 3), // 1, 2, or 3 twinkle cycles per loop — never in unison.
			phase: hash2(i, 73),
		});
	}
	return stars;
}

function starLayer(
	stars: readonly StarSpec[],
	progress: number,
	ramp: MoonRamp,
	boost = 1,
): Map<string, { glyph: string; rgb: Rgb }> {
	const cells = new Map<string, { glyph: string; rgb: Rgb }>();
	for (const star of stars) {
		const wave = 0.5 + 0.5 * Math.cos((progress * star.cycles + star.phase) * TAU);
		// Bias slightly so stars shimmer softly with occasional crisp sparkles.
		const peak = clamp01((0.12 + 0.88 * wave * wave) * boost);
		if (peak < 0.2) continue;
		const glyphIndex = Math.min(STAR_GLYPHS.length - 1, Math.floor(((peak - 0.2) / 0.8) * STAR_GLYPHS.length));
		const glyph = STAR_GLYPHS[glyphIndex]!;
		const tone = peak > 0.82 ? mix(ramp.star, ramp.lit, (peak - 0.82) * 3) : mix(ramp.night, ramp.star, peak ** 0.72);
		cells.set(`${star.row},${star.col}`, { glyph, rgb: tone });
	}
	return cells;
}

/**
 * Merge star glyphs into rendered rows. Only empty space cells are painted over so the moon,
 * clouds, comets, and ocean always take precedence over background stars.
 */
function overlay(
	rows: readonly string[],
	stars: Map<string, { glyph: string; rgb: Rgb }>,
	style: (glyph: string, rgb: Rgb) => string,
): string[] {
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
type SceneFrame = {
	shader: Shader;
	/** Restrict stars to the upper sky (e.g. above an ocean horizon). */
	skyRows?: number;
	/** Brighten stars during dark events such as lunar totality. */
	starBoost?: number;
};

/** A continuously looping celestial scene design. */
export type MoonDesign = {
	/** ASCII design name, for tests and diagnostics. */
	name: string;
	/** Frames per seamless loop cycle. */
	frames: number;
	draw: (frame: number, metrics: SceneMetrics, ramp: MoonRamp) => SceneFrame;
};

const designs: readonly MoonDesign[] = [
	{
		name: "Lunation",
		frames: 180,
		draw(frame, metrics, ramp) {
			const progress = frame / 180;
			const angle = progress * TAU;
			// Start at a luminous waxing gibbous (~0.62*PI) so static frame 0 looks iconic, then
			// sweep smoothly through full, waning crescent, new earthshine, and waxing crescent.
			const phase = (0.62 * Math.PI + angle) % TAU;
			const fullness = 0.5 - 0.5 * Math.cos(phase);
			const haloStrength = 0.12 + 0.52 * fullness ** 1.6;
			const shiftX = Math.sin(angle) * 0.08;
			const shiftY = Math.cos(angle) * 0.04;

			const meteorA = drawMeteor({
				startX: metrics.pxX * 0.14,
				startY: metrics.pxY * 0.14,
				dx: metrics.pxX * 0.2,
				dy: metrics.pxY * 0.34,
				length: 13,
				progress: (progress - 0.12) / 0.14,
				ramp,
			});
			const meteorB = drawMeteor({
				startX: metrics.pxX * 0.88,
				startY: metrics.pxY * 0.1,
				dx: -metrics.pxX * 0.22,
				dy: metrics.pxY * 0.32,
				length: 12,
				progress: (progress - 0.62) / 0.14,
				ramp,
			});

			return {
				shader: compose([
					drawMoon({
						cx: metrics.cx,
						cy: metrics.cy,
						r: metrics.discR,
						phase,
						ramp,
						shiftX,
						shiftY,
					}),
					drawHalo({ cx: metrics.cx, cy: metrics.cy, r: metrics.discR, strength: haloStrength, ramp }),
					meteorA,
					meteorB,
				]),
				starBoost: 0.9 + 0.35 * (1 - fullness),
			};
		},
	},
	{
		name: "Moonrise",
		frames: 180,
		draw(frame, metrics, ramp) {
			const progress = frame / 180;
			const angle = progress * TAU;
			const horizon = Math.round(metrics.pxY * 0.62);
			const r = Math.min(metrics.pxY * 0.24, metrics.pxX * 0.24);
			// Gentle celestial float above the horizon, staying safely clear of the top edge.
			const moonX = metrics.cx + Math.sin(angle) * Math.min(metrics.pxX * 0.12, 16);
			const baseY = Math.max(r * 1.48, horizon - r * 1.05);
			const bob = Math.min(2.6, Math.max(0, baseY - r * 1.38));
			const moonY = baseY - Math.cos(angle) * bob;
			const pulse = 0.42 + 0.18 * Math.sin(angle * 2);

			const moon = drawMoon({
				cx: moonX,
				cy: moonY,
				r,
				phase: Math.PI * (0.86 + 0.08 * Math.sin(angle)),
				ramp,
				shiftX: Math.sin(angle) * 0.05,
			});
			const halo = drawHalo({ cx: moonX, cy: moonY, r, strength: pulse, spread: 0.48, ramp });
			const meteor = drawMeteor({
				startX: metrics.pxX * 0.82,
				startY: metrics.pxY * 0.08,
				dx: -metrics.pxX * 0.18,
				dy: metrics.pxY * 0.22,
				length: 11,
				progress: (progress - 0.35) / 0.13,
				ramp,
			});

			const sea: Shader = (x, y) => {
				if (y < horizon) return null;
				const row = y - horizon;
				if (row === 0) {
					// Delicate shimmering horizon line.
					const hWave = 0.5 + 0.5 * Math.sin(x * 0.22 - angle * 2);
					return hWave > 0.35 ? { color: mix(ramp.night, ramp.halo, hWave * 0.5), alpha: 0.32 } : null;
				}
				const depth = row / Math.max(1, metrics.pxY - horizon); // 0 near horizon, 1 at foreground
				const wave1 = Math.sin(x * 0.34 + row * 1.15 - angle * 4);
				const wave2 = Math.sin(x * 0.17 - row * 0.65 + angle * 2);
				const ripple = wave1 * 0.62 + wave2 * 0.38;

				// Reflection widens naturally in perspective toward the bottom of the frame.
				const halfSpan = r * (0.78 + depth * 1.35);
				const dx = Math.abs(x + 0.5 - moonX);
				if (dx < halfSpan) {
					const column = (1 - dx / halfSpan) ** 0.8;
					const glint = (ripple + 0.35) * column;
					if (glint > 0.14) {
						const bright = clamp01(glint * 0.95);
						return {
							color: mix(ramp.halo, ramp.lit, clamp01(bright * 0.85)),
							alpha: clamp01(0.32 + bright * 0.68),
						};
					}
				}
				// Ambient ocean wave crests across the full panoramic width.
				if (ripple > 0.54) {
					const crest = (ripple - 0.54) / 0.46;
					return {
						color: mix(ramp.night, ramp.halo, crest * 0.65),
						alpha: clamp01(crest * (0.35 + depth * 0.35)),
					};
				}
				return null;
			};

			return {
				shader: compose([sea, moon, halo, meteor]),
				skyRows: Math.max(2, Math.floor(horizon / 4)),
				starBoost: 1.0,
			};
		},
	},
	{
		name: "Eclipse",
		frames: 200,
		draw(frame, metrics, ramp) {
			const progress = frame / 200;
			const r = metrics.discR * 0.95;
			const shadowR = r * 1.24;
			// Smoothly glide Earth's shadow across the moon with an unhurried pause near totality.
			// At frame 0, place the shadow partway onto the limb so static frame 0 already looks dramatic.
			const shifted = (progress + 0.32) % 1;
			const sweep = shifted < 0.72 ? shifted / 0.72 : 1;
			const eased = sweep - 0.08 * Math.sin(sweep * TAU);
			const travel = r * 2.9;
			const shadowX = metrics.cx - travel + eased * (travel * 2);
			const shadowY = metrics.cy - r * 0.08;

			const centerDist = Math.abs(shadowX - metrics.cx) / (r + shadowR);
			const totality = clamp01(1 - centerDist);
			const haloTint = mix(ramp.halo, ramp.blood, totality * 0.65);
			const haloStrength = 0.28 + 0.36 * totality + 0.08 * Math.sin(progress * TAU * 4);

			const meteor = drawMeteor({
				startX: metrics.pxX * 0.16,
				startY: metrics.pxY * 0.12,
				dx: metrics.pxX * 0.22,
				dy: metrics.pxY * 0.36,
				length: 13,
				progress: (progress - 0.18) / 0.12,
				ramp,
			});

			return {
				shader: compose([
					drawMoon({
						cx: metrics.cx,
						cy: metrics.cy,
						r,
						phase: Math.PI * 0.96,
						ramp,
						shadow: { x: shadowX, y: shadowY, r: shadowR },
					}),
					drawHalo({
						cx: metrics.cx,
						cy: metrics.cy,
						r,
						strength: haloStrength,
						spread: 0.46,
						ramp,
						tint: haloTint,
					}),
					meteor,
				]),
				// Stars bloom noticeably brighter during totality.
				starBoost: 0.85 + totality * 0.6,
			};
		},
	},
	{
		name: "Cloudveil",
		frames: 180,
		draw(frame, metrics, ramp) {
			const progress = frame / 180;
			const angle = progress * TAU;
			const r = metrics.discR * 0.94;
			const moon = drawMoon({
				cx: metrics.cx,
				cy: metrics.cy,
				r,
				phase: Math.PI * 0.92,
				ramp,
				shiftX: Math.sin(angle) * 0.05,
			});
			const halo = drawHalo({
				cx: metrics.cx,
				cy: metrics.cy,
				r,
				strength: 0.5 + 0.14 * Math.sin(angle * 2),
				spread: 0.48,
				ramp,
			});

			// Seamless horizontally periodic cloud banks drifting at two parallax speeds.
			const periodBack = 16;
			const periodFront = 12;
			const backDrift = progress * periodBack;
			const frontDrift = progress * periodFront * 2;
			const scaleBackX = periodBack / Math.max(1, metrics.pxX);
			const scaleFrontX = periodFront / Math.max(1, metrics.pxX);

			const foregroundClouds: Shader = (x, y) => {
				const ny = y / Math.max(1, metrics.pxY);
				// Concentrate drifting cloud ribbons across the mid/lower sky so upper stars peek through.
				const band = smoothstep(0.14, 0.44, ny) * smoothstep(1.02, 0.72, ny);
				if (band <= 0.05) return null;
				const n1 = periodicNoise2(x * scaleFrontX - frontDrift, ny * 4.2 + 3.1, periodFront);
				const n2 = periodicNoise2(x * scaleFrontX * 2 - frontDrift * 2, ny * 8.4 + 9.7, periodFront * 2);
				const density = (n1 * 0.68 + n2 * 0.32) * band;
				if (density < 0.46) return null;
				const alpha = clamp01((density - 0.46) * 2.1);
				const dMoon = Math.hypot(x + 0.5 - metrics.cx, y + 0.5 - metrics.cy) / r;
				const silverLining = clamp01(1 - Math.max(0, dMoon - 0.7) / 1.45);
				const color = mix(ramp.night, mix(ramp.halo, ramp.lit, 0.65), silverLining * 0.85);
				return { color, alpha: alpha * 0.78, grain: true };
			};

			const backgroundClouds: Shader = (x, y) => {
				const ny = y / Math.max(1, metrics.pxY);
				const band = smoothstep(0.05, 0.32, ny) * smoothstep(0.95, 0.55, ny);
				if (band <= 0.05) return null;
				const n = periodicNoise2(x * scaleBackX - backDrift, ny * 3.1 + 21.4, periodBack);
				const density = n * band;
				if (density < 0.52) return null;
				const alpha = clamp01((density - 0.52) * 1.4);
				return { color: mix(ramp.night, ramp.halo, 0.28), alpha: alpha * 0.5, grain: true };
			};

			return {
				shader: blendOver(foregroundClouds, compose([moon, halo, backgroundClouds])),
				starBoost: 1.05,
			};
		},
	},
	{
		name: "Orbit",
		frames: 180,
		draw(frame, metrics, ramp) {
			const progress = frame / 180;
			const angle = progress * TAU;
			const r = metrics.discR * 0.88;
			const orbitRx = Math.min(metrics.pxX * 0.42, r * 2.9);
			const orbitRy = Math.min(metrics.pxY * 0.25, r * 0.72);
			const tilt = -0.22;
			// Start with the comet sweeping gracefully in front of the moon so frame 0 is dynamic.
			const theta = (0.32 * Math.PI + angle) % TAU;
			const inFront = Math.sin(theta) > 0;

			const moon = drawMoon({
				cx: metrics.cx,
				cy: metrics.cy,
				r,
				phase: Math.PI * (0.78 + 0.14 * Math.cos(angle)),
				ramp,
				shiftX: Math.sin(angle) * 0.09,
				shiftY: Math.cos(angle) * 0.04,
			});
			const halo = drawHalo({
				cx: metrics.cx,
				cy: metrics.cy,
				r,
				strength: 0.34 + 0.16 * Math.sin(angle * 2),
				spread: 0.45,
				ramp,
			});
			const comet = drawComet({
				cx: metrics.cx,
				cy: metrics.cy,
				rx: orbitRx,
				ry: orbitRy,
				tilt,
				theta,
				ramp,
			});

			// Subtle dotted orbital ring so the comet's 3D path reads immediately across the wide sky.
			const cosT = Math.cos(-tilt);
			const sinT = Math.sin(-tilt);
			const ring: Shader = (x, y) => {
				const rx = x + 0.5 - metrics.cx;
				const ry = y + 0.5 - metrics.cy;
				const lx = rx * cosT - ry * sinT;
				const ly = rx * sinT + ry * cosT;
				const ell = Math.hypot(lx / Math.max(1, orbitRx), ly / Math.max(1, orbitRy));
				if (Math.abs(ell - 1) > 0.045) return null;
				const a = Math.atan2(ly / Math.max(1, orbitRy), lx / Math.max(1, orbitRx));
				const shimmer = 0.5 + 0.5 * Math.sin(a * 12 - angle * 2);
				if (shimmer < 0.72) return null;
				return { color: mix(ramp.night, ramp.halo, 0.45), alpha: (shimmer - 0.72) * 1.4, grain: true };
			};

			const meteor = drawMeteor({
				startX: metrics.pxX * 0.84,
				startY: metrics.pxY * 0.1,
				dx: -metrics.pxX * 0.2,
				dy: metrics.pxY * 0.34,
				length: 12,
				progress: (progress - 0.55) / 0.14,
				ramp,
			});

			return {
				shader: inFront ? compose([comet, moon, halo, ring, meteor]) : compose([moon, comet, halo, ring, meteor]),
				starBoost: 1.05,
			};
		},
	},
];

/** Number of designs the header can pick from. */
export const MOON_DESIGN_COUNT = designs.length;
/** Longest loop cycle across all designs. */
export const MOON_MAX_FRAMES = Math.max(...designs.map((design) => design.frames));

/** Design name, for tests and diagnostics. */
export function moonDesignName(design: number): string {
	return designs[((design % designs.length) + designs.length) % designs.length]!.name;
}

/** Frames per seamless loop cycle of a design. */
export function moonFrameCount(design: number): number {
	return designs[((design % designs.length) + designs.length) % designs.length]!.frames;
}

export type MoonRenderOptions = {
	/** Width of the Braille canvas in terminal cells (defaults to `MOON_CELLS_X`). */
	width?: number;
	/** Height of the Braille canvas in terminal cells (defaults to `MOON_CELLS_Y`). */
	height?: number;
	/** Override the automatic star count. */
	starCount?: number;
};

/**
 * Render one frame of a design as `height` rows, each `width` visible columns.
 * Frames wrap cleanly modulo the design's loop length so the animation runs continuously.
 */
export function renderMoon(
	design: number,
	frame: number,
	ramp: MoonRamp,
	style: (glyph: string, rgb: Rgb) => string,
	options?: number | MoonRenderOptions,
): string[] {
	const resolved: MoonRenderOptions = typeof options === "number" ? { starCount: options } : (options ?? {});
	const cellsX = Math.max(1, Math.floor(resolved.width ?? MOON_CELLS_X));
	const cellsY = Math.max(4, Math.floor(resolved.height ?? MOON_CELLS_Y));
	const chosen = designs[((design % designs.length) + designs.length) % designs.length]!;
	const local = ((Math.floor(frame) % chosen.frames) + chosen.frames) % chosen.frames;
	const metrics = metricsFor(cellsX, cellsY);
	const scene = chosen.draw(local, metrics, ramp);
	const progress = local / chosen.frames;
	const skyRows = Math.max(1, Math.min(cellsY, scene.skyRows ?? cellsY));
	const stars = generateStars(cellsX, cellsY, skyRows, resolved.starCount);
	const starCells = starLayer(stars, progress, ramp, scene.starBoost ?? 1);
	return overlay(toBraille(cellsX, cellsY, scene.shader, style), starCells, style);
}
