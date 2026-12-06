/**
 * Fast terminal column-width measurement.
 *
 * `pi-tui`'s `visibleWidth` drops its ASCII fast path whenever a single non-ASCII
 * glyph appears, falling back to whole-line `Intl.Segmenter` grapheme segmentation;
 * diff line prefixes like `│`/`▎` hit this path (~16-25µs/line measured). Here a
 * constrained single-pass scan handles the vast majority of lines ("ASCII + our
 * own decorative glyphs") and delegates unknown characters, combining clusters, or
 * wide characters directly to `visibleWidth`, guaranteeing identical results.
 *
 * The allowlist is verified against `visibleWidth` at module init: only glyphs with
 * true width 1 enter the map; anything else falls back. ANSI parsing matches `pi-tui`
 * `ansiCodeLength` (CSI recognizes m/G/K/H/J only; OSC/APC up to BEL or ST) so
 * stripping boundaries never drift.
 */
import { visibleWidth } from "@earendil-works/pi-tui";

/** Decorative glyphs drawn by this extension; any character outside this set falls back to `visibleWidth`. */
const CANDIDATE_GLYPHS = "│┃┆┊▎▏▌▐⋮…·•›‹─━┄┈⎿↴⏺⏵⎿✓✗⚠↑↓←→▸▾▴◂⌄⌃⏶⏷■□●○◆◇";

const SINGLE_WIDTH_GLYPHS = new Map<number, number>();
for (const glyph of CANDIDATE_GLYPHS) {
	const codePoint = glyph.codePointAt(0);
	if (codePoint === undefined) continue;
	if (visibleWidth(glyph) === 1) SINGLE_WIDTH_GLYPHS.set(codePoint, 1);
}

/** Matches `pi-tui` `ansiCodeLength` rules; returns 0 if unrecognized (caller falls back). */
function ansiSequenceLength(text: string, pos: number): number {
	const next = text[pos + 1];
	if (next === "[") {
		for (let index = pos + 2; index < text.length; index++) {
			const code = text.charCodeAt(index);
			if (code === 0x6d || code === 0x47 || code === 0x4b || code === 0x48 || code === 0x4a) {
				return index + 1 - pos;
			}
		}
		return 0;
	}
	if (next === "]" || next === "_") {
		for (let index = pos + 2; index < text.length; index++) {
			const code = text.charCodeAt(index);
			if (code === 0x07) return index + 1 - pos;
			if (code === 0x1b && text[index + 1] === "\\") return index + 2 - pos;
		}
		return 0;
	}
	return 0;
}

/**
 * Terminal column width; equivalent to `visibleWidth`, using a single-pass scan for
 * ASCII + decorative glyphs. Unhandled input is delegated directly to `pi-tui` to avoid
 * maintaining a duplicate Unicode width table.
 */
export function measureWidth(text: string): number {
	if (text.length === 0) return 0;

	let width = 0;
	let index = 0;
	while (index < text.length) {
		const code = text.charCodeAt(index);
		// Printable ASCII
		if (code >= 0x20 && code <= 0x7e) {
			width++;
			index++;
			continue;
		}
		if (code === 0x1b) {
			const length = ansiSequenceLength(text, index);
			if (length === 0) return visibleWidth(text);
			index += length;
			continue;
		}
		// Matches pi-tui: tab counts as 3 columns
		if (code === 0x09) {
			width += 3;
			index++;
			continue;
		}
		// Delegate remaining control characters to pi-tui (may be ignored or join grapheme clusters)
		if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return visibleWidth(text);

		const codePoint = text.codePointAt(index);
		if (codePoint === undefined) return visibleWidth(text);
		const glyphWidth = SINGLE_WIDTH_GLYPHS.get(codePoint);
		if (glyphWidth === undefined) return visibleWidth(text);
		width += glyphWidth;
		index += codePoint > 0xffff ? 2 : 1;
	}
	return width;
}
