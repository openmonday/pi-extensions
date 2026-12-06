import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { measureWidth } from "../../../utils/width.ts";

export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
	return count === 1 ? singular : plural;
}

export function splitWriteContentLines(content: string): string[] {
	if (!content) {
		return [];
	}

	const normalized = content.replace(/\r/g, "");
	const lines = normalized.split("\n");
	if (lines.length > 0 && lines[lines.length - 1] === "") {
		lines.pop();
	}
	return lines;
}

export function normalizeCodeWhitespace(text: string): string {
	return text.replace(/\t/g, "    ");
}

export function fitToWidth(text: string, width: number): string {
	// Measure first: diff lines almost always contain non-ASCII glyphs like `│`/`▎`, which forces
	// `truncateToWidth` through full grapheme segmentation (~25µs/line). Pad directly when it already fits.
	// `measureWidth` uses a single-pass scan for "ASCII + box glyphs", falling back to `visibleWidth` otherwise.
	const measured = measureWidth(text);
	if (measured === width) return text;
	if (measured < width) return `${text}${" ".repeat(width - measured)}`;
	const trimmed = truncateToWidth(text, width, "");
	const gap = Math.max(0, width - visibleWidth(trimmed));
	return gap > 0 ? `${trimmed}${" ".repeat(gap)}` : trimmed;
}

/** Max visual lines a single logical line may wrap into before truncating with `…` (delta's wrap-max-lines idea). */
export const MAX_WRAPPED_LINES = 24;

export function wrapToWidth(text: string, width: number, wordWrap: boolean): string[] {
	if (width <= 0) {
		return [""];
	}

	if (!wordWrap) {
		return [fitToWidth(text, width)];
	}

	const wrapped = wrapTextWithAnsi(text, width);
	if (wrapped.length === 0) {
		return [fitToWidth("", width)];
	}

	// Minified JS/CSS can be tens of thousands of chars on one line; full wrapping would blow up
	// collapsed cards to thousands of lines. Keep the first N visual rows and cap the last at width-1 + `…`.
	const capped =
		wrapped.length > MAX_WRAPPED_LINES
			? [
					...wrapped.slice(0, MAX_WRAPPED_LINES - 1),
					withEllipsis(wrapped[MAX_WRAPPED_LINES - 1]!, width),
				]
			: wrapped;

	return capped.map((line) => fitToWidth(line, width));
}

function withEllipsis(line: string, width: number): string {
	const room = Math.max(0, width - 1);
	const clipped = visibleWidth(line) > room ? truncateToWidth(line, room, "") : line;
	return `${clipped}…`;
}
