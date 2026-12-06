/** Live tail preview for bash: takes the last N output lines while running, kept once settled. Pure functions. */

/** Default tail window line count when `liveToolPreviewLines` is unset. */
export const BASH_LIVE_PREVIEW_LINES = 5;

export type BashLivePreview = {
	/** Total output line count (after stripping trailing blank lines). */
	total: number;
	/** Truncation header (`… (M earlier lines)`), or null when not truncated. */
	header: string | null;
	/** Tail window lines in original order. */
	tail: string[];
};

/**
 * Scan backward from the end to find the start offset of the last `limit` lines.
 * Avoids splitting the entire output during streaming updates for long commands.
 */
function tailStartIndex(text: string, limit: number): number {
	let position = text.length;
	let lines = 0;
	while (lines < limit) {
		if (position <= 0) return 0;
		const newline = text.lastIndexOf("\n", position - 1);
		if (newline < 0) return 0;
		lines++;
		position = newline;
	}
	return position + 1;
}

function countNewlines(text: string): number {
	let count = 0;
	let index = text.indexOf("\n");
	while (index !== -1) {
		count++;
		index = text.indexOf("\n", index + 1);
	}
	return count;
}

/** Length after stripping trailing newlines (allocates no new string). */
function trimmedEnd(text: string): number {
	let end = text.length;
	while (end > 0 && text.charCodeAt(end - 1) === 10) end--;
	return end;
}

type PreviewCache = {
	text: string;
	/** Text without trailing newlines; used as prefix baseline on streaming appends. */
	normalized: string;
	limit: number;
	total: number;
	result: BashLivePreview;
};

/** Last input -> result cache: reused across same-frame re-renders without rescanning. */
let lastPreview: PreviewCache | null = null;

/** Slice the output tail window; for empty output `total` is 0 and `tail` is empty (caller falls back to Pending). */
export function bashLivePreview(text: string, limit: number): BashLivePreview {
	const safeLimit = Math.max(1, limit);
	if (lastPreview?.limit === safeLimit && lastPreview.text === text) {
		return lastPreview.result;
	}

	// Streaming append fast path: when new output extends the previous one, scan only
	// the appended suffix instead of recounting newlines in 6MB of output.
	// Inputs with CR have different semantics (global replacement shifts offsets), so use the slow path.
	if (text.indexOf("\r") === -1 && lastPreview) {
		const previous = lastPreview;
		const end = trimmedEnd(text);
		if (
			previous.limit === safeLimit &&
			previous.total > 0 &&
			end >= previous.normalized.length &&
			// slice comparison is an order of magnitude faster than startsWith (V8 uses memcmp fast path on slices).
			text.slice(0, previous.normalized.length) === previous.normalized
		) {
			const delta =
				end > previous.normalized.length ? text.slice(previous.normalized.length, end) : "";
			const normalized = end === text.length ? text : text.slice(0, end);
			const total = previous.total + countNewlines(delta);
			const combined = `${previous.result.tail.join("\n")}${delta}`.split("\n");
			const tail = combined.length > safeLimit ? combined.slice(-safeLimit) : combined;
			const hidden = total - tail.length;
			const result: BashLivePreview = {
				total,
				header: hidden > 0 ? `… (${hidden} earlier lines)` : null,
				tail,
			};
			lastPreview = { text, normalized, limit: safeLimit, total, result };
			return result;
		}
	}

	// Only run global CR normalization when CR is present; walk back trailing newlines manually instead of regex scanning from start.
	const normalized = text.indexOf("\r") === -1 ? text : text.replace(/\r\n?/g, "\n");
	const end = trimmedEnd(normalized);
	if (!/\S/.test(normalized.slice(0, end))) {
		const result: BashLivePreview = { total: 0, header: null, tail: [] };
		lastPreview = { text, normalized: "", limit: safeLimit, total: 0, result };
		return result;
	}

	const trimmed = end === normalized.length ? normalized : normalized.slice(0, end);
	const total = countNewlines(trimmed) + 1;
	const start = tailStartIndex(trimmed, safeLimit);
	const tail = trimmed.slice(start).split("\n");
	const hidden = total - tail.length;
	const result: BashLivePreview = {
		total,
		header: hidden > 0 ? `… (${hidden} earlier lines)` : null,
		tail,
	};
	lastPreview = { text, normalized: trimmed, limit: safeLimit, total, result };
	return result;
}
