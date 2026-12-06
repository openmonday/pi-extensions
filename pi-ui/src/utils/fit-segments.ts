import { visibleWidth } from "@earendil-works/pi-tui";

export type FitSegment = {
	/** Segment text (plain-text column width; callers handle styling). */
	text: string;
	/** Priority: higher numbers are sacrificed later. */
	priority: number;
	/** Compact replacement tried in pass 1 (e.g. "" for detail); omitted to jump straight to truncation. */
	compactText?: string;
	/** Custom segment truncation; defaults to tail truncation with ellipsis. */
	truncate?: (text: string, maxWidth: number, ellipsis: string) => string;
};

/** Default segment truncation: keep head, append ellipsis when wider than maxWidth (CJK by column width). */
export function truncateSegmentEnd(text: string, maxWidth: number, ellipsis = "…"): string {
	if (visibleWidth(text) <= maxWidth) return text;
	if (maxWidth <= 0) return "";
	const mark = visibleWidth(ellipsis) <= maxWidth ? ellipsis : "";
	const budget = Math.max(0, maxWidth - visibleWidth(mark));
	let head = "";
	for (const char of Array.from(text)) {
		if (visibleWidth(head + char) > budget) break;
		head += char;
	}
	return `${head}${mark}`;
}

/**
 * Fit segments into maxWidth by priority (reimplemented from pi-open-tui fitSegmentsByPriority):
 * first compact whole segments (lowest priority first), then truncate/drop lowest-priority
 * segments one by one, returning surviving segments in original order (caller joins them).
 */
export function fitSegmentsByPriority(
	segments: readonly FitSegment[],
	maxWidth: number,
	ellipsis = "…",
	/** Separator width between segments (1 for space-joined, 0 for direct concat). */
	separatorWidth = 1,
): string[] {
	if (maxWidth <= 0) return [];
	const gap = Math.max(0, separatorWidth);
	const items = segments.map((segment) => ({
		text: segment.text,
		compactText: segment.compactText,
		priority: segment.priority,
		truncate: segment.truncate,
		width: visibleWidth(segment.text),
	}));
	const totalWidth = () => {
		const active = items.filter((item) => item.text !== "");
		return active.reduce((sum, item) => sum + item.width, 0) + Math.max(0, active.length - 1) * gap;
	};
	// totalWidth includes 1-column gap between segments; extra gap is absorbed by the truncation loop if joiner is "".
	if (totalWidth() <= maxWidth) return items.map((item) => item.text);
	// Pass 1: compact whole segments starting from lowest priority (e.g. drop detail).
	const byPriority = [...items].sort((a, b) => a.priority - b.priority);
	for (const item of byPriority) {
		if (item.compactText === undefined || visibleWidth(item.compactText) >= item.width) continue;
		item.text = item.compactText;
		item.width = visibleWidth(item.text);
		if (totalWidth() <= maxWidth) break;
	}
	while (totalWidth() > maxWidth) {
		let target = -1;
		for (let i = 0; i < items.length; i++) {
			const current = items[i]!;
			if (current.text === "") continue;
			if (target === -1 || current.priority < items[target]!.priority) target = i;
		}
		if (target === -1) break;
		const others = items.filter((_, i) => i !== target && items[i]!.text !== "");
		const othersWidth =
			others.reduce((sum, item) => sum + item.width, 0) + Math.max(0, others.length - 1) * gap;
		const rest = items[target]!;
		const available = maxWidth - othersWidth - (others.length > 0 ? gap : 0);
		if (available <= Math.max(1, visibleWidth(ellipsis))) {
			rest.text = "";
			rest.width = 0;
			continue;
		}
		if (available < rest.width) {
			const truncate = rest.truncate ?? truncateSegmentEnd;
			rest.text = truncate(rest.text, available, ellipsis);
			rest.width = visibleWidth(rest.text);
			continue;
		}
		break;
	}
	return items.filter((item) => item.text !== "").map((item) => item.text);
}
