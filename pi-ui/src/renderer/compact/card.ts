/**
 * Compact card painting: background derivation, expanded panel layout, and live slot trimming.
 *
 * Pure rendering helpers holding no round state; extracted from mode.ts to
 * shrink the main file. `mode.ts` still re-exports `stripSlotHint` so import paths hold.
 */
import { Box, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	contentRowRange,
	hasVisibleText,
	type ImageRowKind,
	imageBlockRows,
	removeStyledRange,
	stripBackgroundAnsi,
	stripTerminalSequencesPreservingLayout,
} from "../../utils/ansi-text.ts";
import { imageBackgroundRow, paddedBackgroundRow } from "../tool/grouping.ts";
import { getMessageDisplayTheme } from "../tool/message-display.ts";
import { isToolTuiFullscreen } from "../tool/names.ts";
import { aggregateToolCardBgSlot, toolCardBgSlot } from "../tool/tool-state.ts";

/**
 * Whether a panel child's lines match the previous frame. Reference equality is common
 * (children cache their own lines), but pi's Spacer.render allocates a fresh array every
 * call; checking by reference alone would repaint the whole panel every frame (~30us/line).
 * Treat line-by-line identical arrays as cache hits.
 */
function samePaintedLines(left: string[], right: string[]): boolean {
	if (left === right) return true;
	if (left.length !== right.length) return false;
	for (let index = 0; index < left.length; index++) {
		if (left[index] !== right[index]) return false;
	}
	return true;
}

export function fallbackTheme(): any {
	return {
		fg: (_color: string, text: string) => text,
		italic: (text: string) => text,
		bold: (text: string) => text,
	};
}

export function themeOf(): any {
	return getMessageDisplayTheme() ?? fallbackTheme();
}

/** RGB -> HSL (h in [0,1), l/s in [0,1]). */
function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
	r /= 255;
	g /= 255;
	b /= 255;
	const max = Math.max(r, g, b);
	const min = Math.min(r, g, b);
	const l = (max + min) / 2;
	if (max === min) return [0, 0, l];
	const d = max - min;
	const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
	let h: number;
	switch (max) {
		case r:
			h = (g - b) / d + (g < b ? 6 : 0);
			break;
		case g:
			h = (b - r) / d + 2;
			break;
		default:
			h = (r - g) / d + 4;
	}
	return [h / 6, l, s];
}

/** HSL -> RGB (h in [0,1), l/s in [0,1]). */
function hslToRgb(h: number, l: number, s: number): [number, number, number] {
	if (s === 0) {
		const v = Math.round(l * 255);
		return [v, v, v];
	}
	const hue2rgb = (p: number, q: number, t: number): number => {
		if (t < 0) t += 1;
		if (t > 1) t -= 1;
		if (t < 1 / 6) return p + (q - p) * 6 * t;
		if (t < 1 / 2) return q;
		if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
		return p;
	};
	const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
	const p = 2 * l - q;
	return [
		Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
		Math.round(hue2rgb(p, q, h) * 255),
		Math.round(hue2rgb(p, q, h - 1 / 3) * 255),
	];
}

/** Inner tool call card background: darken userMessageBg via HSL (l * 0.7) for
 *  nested contrast against the outer card; returns unchanged if non-RGB or already dark enough. */
function darkenBgAnsi(theme: any, slot: string): string {
	const prefix = typeof theme?.getBgAnsi === "function" ? String(theme.getBgAnsi(slot)) : "";
	const m = prefix.match(/48;2;(\d+);(\d+);(\d+)/);
	if (!m) return prefix;
	const [h, l, s] = rgbToHsl(Number(m[1]), Number(m[2]), Number(m[3]));
	if (l <= 0.05) return prefix; // Already dark enough; do not darken further
	const [r, g, b] = hslToRgb(h, l * 0.7, s);
	return `\x1b[48;2;${r};${g};${b}m`;
}

/** Darker tool card row: inset 1 col on each side (including the card's own padding)
 *  so background covers only the content area, restoring background across trailing resets. */
function toolCardBgRow(
	theme: any,
	slot: string,
	bgAnsi: string,
	line: string,
	width: number,
): string {
	const leftInset = 1;
	const rightInset = 1;
	const contentWidth = Math.max(0, width - leftInset - rightInset);
	// 1-col inner padding on left and right inside the dark block; strip existing leading spaces and realign.
	const text = stripBackgroundAnsi(line).replace(/^ +/, "");
	const innerPad = 2;
	const clipped = truncateToWidth(text, Math.max(0, contentWidth - innerPad), "");
	const pad = Math.max(0, contentWidth - innerPad - visibleWidth(clipped));
	const body = ` ${clipped}${" ".repeat(pad)} `;
	const stable = body.replace(/\x1b\[(?:0)?m/g, (reset) => reset + bgAnsi);
	const outerBg = typeof theme?.getBgAnsi === "function" ? String(theme.getBgAnsi(slot)) : "";
	const inset = (n: number) => (outerBg ? `${outerBg}${" ".repeat(n)}\x1b[49m` : " ".repeat(n));
	return `${inset(leftInset)}${bgAnsi}${stable}\x1b[49m${inset(rightInset)}`;
}
/** Expanded edit/write card: picks background slot from its own tool state without dark/inset card styling. */
export function editWriteExpandedCard(theme: any, component: any): any {
	const slot = toolCardBgSlot(component);
	return new Box(
		1,
		1,
		typeof theme.bg === "function" ? (text: string) => theme.bg(slot, text) : undefined,
	);
}

/** Compact expanded panel: outer card keeps expanded card background; expanded thinking gets
 *  a darker inner card (its Box shares the outer bg color so it would blend without contrast),
 *  while tool cards sit directly on the outer card background.
 *  Prepend 1 separator row before each child (unless the previous row is already blank), and
 *  trim each child's own leading/trailing blanks so they don't stack with outer/inner padding
 *  (inline image filler rows are kept, see contentRowRange).
 *  hits: row ranges and hit targets per child (thinking hits itself, tool hits the tool component)
 *  for clicking hints after expansion. When toolHits is false, tools are unmapped and clicks stay on the outer panel.
 *  live=true: for live slots, omits background and top/bottom blank rows, prefixing first row with `⎿`
 *  and aligning continuation rows (Claude Code ⎿ style). Row mapping stays 1:1 so hit rows need no shift.
 */
export function layoutExpandedToolCard(
	theme: any,
	children: any[],
	width: number,
	paints?: string[][],
	toolHits = false,
	live = false,
): { lines: string[]; hits: Array<{ child: any; start: number; end: number }> } {
	const slot = aggregateToolCardBgSlot(children.map((child) => child?.__ccTool).filter(Boolean));
	const toolBgAnsi = darkenBgAnsi(theme, slot);
	// Aggregate outer panel background slot by tool states in the group (matches default mode group card):
	// error if any failed, pending if none failed and any running, success if all succeeded.
	const outerSlot = slot;
	/** Prefix marker width per line in live mode (`⎿ ` on first row, aligning spaces on rest). */
	const markerWidth = live ? 2 : 0;
	const innerWidth = Math.max(0, width - 2 - markerWidth);
	const lines: string[] = [];
	const hits: Array<{ child: any; start: number; end: number }> = [];
	const isThinkingPreview = (child: any) => typeof child?.setHintHovered === "function";
	let lastBlank = false;
	/** Leading indent consumed from live first row; shift continuation rows left by the same amount to preserve relative alignment. */
	let liveLead = 0;
	const pushRow = (raw: string, imageKind?: ImageRowKind) => {
		// Inline images: live slot uses no background (anchor gets `⎿`, filler stays zero-width);
		// panel mode decides per fullscreen/regular renderer whether to paint bg on image rows (see imageBackgroundRow).
		if (imageKind) {
			if (live) lines.push(imageKind === "filler" ? "" : `${theme.fg("muted", "⎿")} ${raw}`);
			else {
				// Same as regular lines: strip 1-col lead; the padded background row supplies the 1-col left margin.
				const line = raw.replace(/^((?:\x1b\[[0-?]*[ -/]*[@-~])*) /, "$1");
				lines.push(imageBackgroundRow(theme, outerSlot, line, imageKind, width));
			}
			return;
		}
		if (!live) {
			// Panel pad 1 is the sole left margin: strip the 1-col lead baked into collapsed child lines,
			// otherwise title shifts to col 2 and `⎿` to col 4, breaking symmetry.
			const line = raw.replace(/^((?:\x1b\[[0-?]*[ -/]*[@-~])*) /, "$1");
			lines.push(paddedBackgroundRow(theme, outerSlot, line, width));
			return;
		}
		// Do not repeat expand hints inside the live slot (see SLOT_HINT_PATTERNS).
		const line = stripSlotHint(raw);
		// Tool card rows start with SGR: indent spaces come after ANSI.
		const head = line.match(/^((?:\x1b\[[0-9;]*m)*)( *)/);
		const ansi = head?.[1] ?? "";
		const spaces = head?.[2]?.length ?? 0;
		const first = lines.length === 0;
		if (first) liveLead = spaces;
		// Prefix first row with muted `⎿` (same color as default-mode tool result rows); trim continuation indent by liveLead.
		// Keep leading SGR on both sides so rows don't drop back to terminal default fg.
		const marker = first ? `${theme.fg("muted", "⎿")} ` : "  ";
		const lead = first ? spaces : Math.min(spaces, liveLead);
		lines.push(
			`${marker}${ansi}${truncateToWidth(line.slice(ansi.length + lead), innerWidth, "")}`,
		);
	};
	const pushBlank = () => {
		if (live || lastBlank) return;
		lines.push(paddedBackgroundRow(theme, outerSlot, "", width));
		lastBlank = true;
	};
	for (let childIndex = 0; childIndex < children.length; childIndex++) {
		const child = children[childIndex];
		const painted = paints?.[childIndex];
		const childLines = Array.isArray(painted) ? painted : child.render(innerWidth);
		const innerCard = !live && isThinkingPreview(child) && child.expanded === true;
		// Inline images extend range by placement: blanks around anchor hold image slots and must not be trimmed.
		const { first, last } = contentRowRange(childLines);
		if (first < 0) {
			if (live) continue;
			for (const line of childLines) {
				lines.push(paddedBackgroundRow(theme, outerSlot, line, width));
				lastBlank = !hasVisibleText(line);
			}
			continue;
		}
		if (!innerCard) pushBlank();
		const rangeStart = lines.length;
		// Expanded thinking uses a darker inner card (1 padding row top/bottom); tools sit directly on the outer card.
		const imageKinds = innerCard ? undefined : imageBlockRows(childLines);
		const paintChild = (line: string, index?: number) =>
			innerCard
				? lines.push(toolCardBgRow(theme, slot, toolBgAnsi, line, width))
				: pushRow(line, index === undefined ? undefined : imageKinds?.get(index));
		if (innerCard) paintChild("");
		for (let i = first; i <= last; i++) paintChild(childLines[i], i);
		if (innerCard) paintChild("");
		// Inner card's bottom padding is not an outer separator: reserve 1 outer blank before the following child.
		lastBlank = false;
		// Thinking hits itself; tools map back to the tool component only when secondary expansion is enabled in expanded cards.
		if (isThinkingPreview(child)) hits.push({ child, start: rangeStart, end: lines.length });
		else if (toolHits && child.__ccTool) {
			hits.push({ child: child.__ccTool, start: rangeStart, end: lines.length });
		}
	}
	pushBlank();
	return { lines, hits };
}

export function compactRoundCard(
	cardItems: Array<{ child?: any; tool?: any }>,
	toolRender: (tool: any, width: number) => string[],
	/** When true, tool rows inside the card map to the tool component for secondary click-to-expand (whole-round expanded card). */
	toolHits = false,
	/** When true, use live slot layout: no blank rows and `⎿` on the first row. */
	live = false,
): any {
	const children: any[] = [];
	for (const item of cardItems) {
		if (item.child) children.push(item.child);
		else if (item.tool) {
			const tool = item.tool;
			children.push({
				__ccToolCard: true,
				__ccTool: tool,
				render: (innerWidth: number) => toolRender(tool, innerWidth),
				invalidate: () => tool.invalidate?.(),
			});
		}
	}
	/** Available width for child blocks: live also reserves the leading `⎿ ` marker. */
	const contentWidth = (width: number) => Math.max(0, width - 2 - (live ? 2 : 0));
	let paint:
		| {
				width: number;
				theme: unknown;
				/** Background slot is part of the panel input: never reuse a cached card across background changes. */
				bgSlot: string;
				/** Image row output differs between fullscreen and regular (see imageBackgroundRow). */
				fullscreen: boolean;
				paints: string[][];
				lines: string[];
				hits: Array<{ child: any; start: number; end: number }>;
		  }
		| undefined;
	const layout = (width: number) => {
		const theme = themeOf();
		// Matches default-mode group card: outer background aggregates group tools; rounds with only
		// thinking/text have no tool state and use neutral pending bg rather than faking tool-success green.
		const toolChildren = children.map((child) => child?.__ccTool).filter(Boolean);
		const bgSlot =
			toolChildren.length > 0 ? aggregateToolCardBgSlot(toolChildren) : "toolPendingBg";
		const innerWidth = contentWidth(width);
		const paints = children.map((child) => {
			const lines = child.render?.(innerWidth);
			return Array.isArray(lines) ? lines : [];
		});
		if (
			paint &&
			paint.width === width &&
			paint.theme === theme &&
			paint.bgSlot === bgSlot &&
			paint.fullscreen === isToolTuiFullscreen() &&
			paint.paints.length === paints.length &&
			paint.paints.every((item, index) => samePaintedLines(item, paints[index]))
		) {
			return paint;
		}
		const laid = layoutExpandedToolCard(theme, children, width, paints, toolHits, live);
		paint = {
			width,
			theme,
			bgSlot,
			fullscreen: isToolTuiFullscreen(),
			paints,
			lines: laid.lines,
			hits: laid.hits,
		};
		return paint;
	};
	return {
		children,
		render(width: number): string[] {
			return layout(width).lines;
		},
		childAtRow(localRow: number, width: number) {
			for (const hit of layout(width).hits) {
				if (localRow >= hit.start && localRow < hit.end) return hit.child;
			}
			return null;
		},
		invalidate() {
			paint = undefined;
			for (const child of children) child.invalidate?.();
		},
	};
}

/** Action phrases for expand entry: our `click to show more` or pi's `<key> to expand` (key name may be missing). */
const EXPAND_ACTION = String.raw`(?:click to show more|(?:[\w/+]+\s+)?to (?:show more|expand))`;

/**
 * Expand hints only appear at the end of a line: run regex only on the tail slice so per-line cost is O(1).
 * Inline image payloads (base64 kitty graphics) can reach hundreds of KB per line and would stall frames if scanned whole.
 */
const SLOT_HINT_WINDOW = 200;
/** Only lines containing one of these markers in the window can have an expand hint; skip regex on payloads and code. */
const SLOT_HINT_MARKERS = ["to expand", "to show more"];

const SLOT_HINT_PATTERNS: RegExp[] = [
	// Inside parentheses: `(9 more lines, click to show more)` / `(195 earlier lines, ctrl+o to expand)` —
	// strip only the action phrase, preserving closing paren and count.
	new RegExp(String.raw`,\s*[^()]*?${EXPAND_ACTION}(?=\))`),
	// Trailing directly at end of line: strip the entire suffix.
	// Separator dot: ccstyle uses `·`, while keeping compatibility with legacy frames and pi's `•`.
	new RegExp(String.raw`\s*(?:[•·]\s*)?${EXPAND_ACTION}\s*$`),
];

/** Exported for unit tests: window boundary and key-name length are critical to performance and trimming. */
export function stripSlotHint(line: string): string {
	// Split offset may land mid-escape-sequence; the fragment stays harmless window-head text since both patterns anchor at line end.
	const head = line.slice(0, Math.max(0, line.length - SLOT_HINT_WINDOW));
	const tail = line.slice(head.length);
	const plain = stripTerminalSequencesPreservingLayout(tail);
	if (!SLOT_HINT_MARKERS.some((marker) => plain.includes(marker))) return line;
	for (const re of SLOT_HINT_PATTERNS) {
		const match = re.exec(plain);
		if (!match) continue;
		// Remove range instead of truncating and rebuilding plain text so closing paren keeps its dim style instead of reverting to default fg.
		return head + removeStyledRange(tail, match.index, match.index + match[0].length);
	}
	return line;
}
