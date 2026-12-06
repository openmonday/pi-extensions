/**
 * Fullscreen sticky user message header.
 *
 * Once the first body line of a userMessage scrolls above the top of the viewport,
 * pin that line at the top edge (single-line truncated) until the next user message
 * scrolls past the top; clicking the sticky bar jumps back to the start of that message.
 * Triggered strictly by scroll position, regardless of message length.
 * Regular mode relies on terminal scrollback with no app viewport, so it does not participate.
 *
 * Two patches:
 * - UserMessageComponent.render injects zero-width markers (\x1b_cc:p / \x1b_cc:P)
 *   for exact message line boundaries; injected only in fullscreen (regular has no consumer
 *   and must not leak markers to the terminal).
 * - TuiAltScreen.compositeScrollToEndIndicator wrapper: strips markers and composites
 *   the sticky bar onto the top viewport row.
 */

import { UserMessageComponent } from "@earendil-works/pi-coding-agent";
import {
	compositeTuiLine,
	stripTerminalSequences,
	TuiAltScreen,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { config } from "../../config/config.ts";
import {
	patchRegistry,
	STICKY_PROMPT_FRAME_PATCH,
	STICKY_PROMPT_MARKER_PATCH,
	STICKY_PROMPT_STATE_SLOT,
} from "../../utils/patch-keys.ts";
import { isToolTuiFullscreen } from "../tool/names.ts";
import type { SgrMousePacket } from "./packets.ts";
import { dockScrollButtonActive, setScrollButtonVisible } from "./scroll.ts";

/** Zero-width APC markers on first/last body lines; ignored by terminal and stripped before compositing. */
const MESSAGE_START = "\x1b_cc:p\x07";
const MESSAGE_END = "\x1b_cc:P\x07";
const MESSAGE_MARKER_RE = /\x1b_cc:[pP]\x07/g;
/** kitty/iTerm2 image rows: compositing would corrupt image payloads, so pass them through untouched. */
const KITTY_IMAGE = "\x1b_G";
const ITERM2_IMAGE = "\x1b]1337;File=";

const STICKY_LEAD = " ";
const STICKY_HINT_TEXT = " [click to jump]";
/** Omit click hint below this viewport width so the prompt text has room first. */
const STICKY_HINT_MIN_WIDTH = 24;

type StickyPromptState = {
	/** Most recent frame's layout object: identity-checked against tui.currentLayout before using previous row numbers. */
	layout: any;
	visible: boolean;
	hovered: boolean;
	/** Screen row of the sticky bar plus starting col and available width from the latest frame. */
	row: number;
	x: number;
	width: number;
	/** Content row number of the message start. */
	jumpRow: number;
	text: string;
	theme: any;
};

function stickyState(): StickyPromptState {
	return patchRegistry.ensure(STICKY_PROMPT_STATE_SLOT, () => ({
		layout: null,
		visible: false,
		hovered: false,
		row: -1,
		x: 0,
		width: 0,
		jumpRow: 0,
		text: "",
		theme: null,
	}));
}

export function setStickyPromptTheme(theme: any): void {
	stickyState().theme = theme;
}

export function resetStickyPromptState(): void {
	const state = stickyState();
	state.layout = null;
	state.visible = false;
	state.hovered = false;
}

/** Feature toggle: active in fullscreen only; off mode restores native rendering. */
function stickyPromptActive(): boolean {
	return config.stickyUserMessage && config.mode !== "off";
}

function setStickyHovered(hovered: boolean): boolean {
	const state = stickyState();
	if (state.hovered === hovered) return false;
	state.hovered = hovered;
	return true;
}

function lineText(line: string): string {
	return stripTerminalSequences(line).trim();
}

function isImageLine(line: string): boolean {
	return line.includes(KITTY_IMAGE) || line.includes(ITERM2_IMAGE);
}

/** Current prompt cursor: start is the first message row (jump target); textRow is the first body row (sticky text). */
type PromptCursor = {
	start: number;
	textRow: number;
};

/** Max rows scanned inside a message for the first body line; exceeding this means the message has no text body. */
const PROMPT_TEXT_SCAN_LIMIT = 64;

/**
 * The latest userMessage at or above the top of the viewport is the active prompt.
 * Ignores END marker: once a prompt scrolls above the top, it stays pinned until the next prompt scrolls past the top.
 */
function scanPrompt(lines: readonly string[], row: number): PromptCursor | null {
	let start = -1;
	for (let i = Math.min(row, lines.length - 1); i >= 0; i--) {
		if ((lines[i] ?? "").includes(MESSAGE_START)) {
			start = i;
			break;
		}
	}
	if (start < 0) return null;
	const textRow = findPromptTextRow(lines, start);
	return textRow < 0 ? null : { start, textRow };
}

/** First body line: skip blank lines inside the message, bounded by END marker so assistant text isn't read. */
function findPromptTextRow(lines: readonly string[], start: number): number {
	const end = findMessageEnd(lines, start);
	if (end < 0) return -1;
	for (let i = start; i <= end; i++) {
		if (lineText(lines[i] ?? "") !== "") return i;
	}
	return -1;
}

function findMessageEnd(lines: readonly string[], start: number): number {
	const limit = Math.min(lines.length - 1, start + PROMPT_TEXT_SCAN_LIMIT);
	for (let i = start; i <= limit; i++) {
		if ((lines[i] ?? "").includes(MESSAGE_END)) return i;
	}
	return -1;
}

/** Primary scroll view layout box: prefer matching scrollView reference, falling back to the first scroll box with content lines. */
function findScrollBox(box: any, scrollView: any): any {
	let fallback: any = null;
	const visit = (node: any): any => {
		if (!node) return null;
		if (scrollView && node.scrollView === scrollView) return node;
		if (!fallback && Array.isArray(node.scrollContentLines) && node.scrollContentLines.length > 0) {
			fallback = node;
		}
		for (const child of node.children ?? []) {
			const hit = visit(child);
			if (hit) return hit;
		}
		return null;
	};
	return visit(box) ?? fallback;
}

export type StickyPromptInfo = {
	row: number;
	x: number;
	width: number;
	jumpRow: number;
	text: string;
};

/**
 * Screen row and column of the top scrollbar track cell; returns null when that cell is
 * the thumb, when the track is already at the top (non-clickable), or when no scrollbar is shown.
 * Clicking the top track cell is treated by Pi as jumping to session start.
 * Uses the same formula as pi-tui getScrollbarGeometry (not exported at package root): thumb is at least 2 rows,
 * positioned by scrollTop's ratio over the scrollable range.
 */
export function scrollbarTopTrackCell(box: any): { row: number; col: number } | null {
	const view = box?.scrollView;
	const rect = box?.rect;
	const clip = box?.clip;
	if (!view?.isScrollbarVisible || !rect || !clip || rect.width <= 0 || rect.height <= 0)
		return null;
	const column = rect.x + rect.width - 1;
	if (column < clip.x || column >= clip.x + clip.width) return null;
	const contentHeight = box.children?.[0]?.rect?.height ?? box.scrollContentLines?.length ?? 0;
	const trackHeight = rect.height;
	if (contentHeight <= 0) return null;
	const thumbHeight = Math.max(
		Math.min(2, trackHeight),
		Math.min(trackHeight, Math.round((trackHeight * trackHeight) / contentHeight)),
	);
	const maxScrollTop = Math.max(0, contentHeight - trackHeight);
	const maxThumbTop = trackHeight - thumbHeight;
	const scrollTop = Number(view.scrollTop ?? 0);
	const thumbTop =
		rect.y + (maxScrollTop === 0 ? 0 : Math.round((scrollTop / maxScrollTop) * maxThumbTop));
	// Return only when the top cell is track rather than thumb; if thumb is at the top, dragging owns it.
	return thumbTop > clip.y ? { row: clip.y, col: column } : null;
}

/** Return sticky bar placement and text when the viewport top is below the userMessage's first body line. */
export function computeStickyPrompt(tui: any, layout: any): StickyPromptInfo | null {
	if (!layout?.root) return null;
	const scrollView = layout.primaryScrollView ?? tui?.getPrimaryScrollView?.();
	const box = findScrollBox(layout.root, scrollView);
	const lines = box?.scrollContentLines as readonly string[] | undefined;
	const clip = box?.clip;
	if (!box || !Array.isArray(lines) || !clip || clip.width <= 0 || clip.height <= 0) return null;
	const scrollTop = Math.max(0, Math.floor(Number(box.scrollView?.scrollTop ?? 0)));
	if (scrollTop <= 0) return null;
	const cursor = scanPrompt(lines, scrollTop);
	if (!cursor) return null;
	// If the first body line is still visible in the viewport, the message is already in view; no pin needed.
	if (cursor.textRow >= scrollTop) return null;
	const scrollbar = box.scrollView?.isScrollbarVisible === true && clip.width > 1;
	return {
		row: clip.y,
		x: clip.x,
		width: scrollbar ? clip.width - 1 : clip.width,
		// Jump to the first message row rather than the body row: native message blocks have top/bottom padding that would be clipped.
		jumpRow: cursor.start,
		text: lineText(lines[cursor.textRow] ?? ""),
	};
}

/**
 * Full-width bar with userMessageBg: body text + click hint (leading space aligns with message body).
 * truncateToWidth inserts a style reset at the truncation point, which must be stripped before
 * applying the background so the ellipsis and hint don't drop back to terminal default colors.
 */
export function stickyPromptBar(text: string, width: number, hovered: boolean, theme: any): string {
	const hint = width >= STICKY_HINT_MIN_WIDTH ? STICKY_HINT_TEXT : "";
	const room = Math.max(0, width - visibleWidth(STICKY_LEAD) - visibleWidth(hint));
	const body = stripTerminalSequences(truncateToWidth(text, room, "…"));
	const pad = " ".repeat(
		Math.max(0, width - visibleWidth(STICKY_LEAD) - visibleWidth(body) - visibleWidth(hint)),
	);
	const plain = STICKY_LEAD + body + pad + hint;
	try {
		if (typeof theme?.fg !== "function" || typeof theme?.bg !== "function") return plain;
		return theme.bg("userMessageBg", theme.fg(hovered ? "text" : "dim", plain));
	} catch {
		// Fall back to unstyled text if the theme slot is missing so frame rendering never breaks.
		return plain;
	}
}

/** Message markers in screen lines must be stripped before writing to the terminal. */
function stripMessageMarkers(lines: string[]): string[] {
	const dirty = lines.some(
		(line) =>
			typeof line === "string" && (line.includes(MESSAGE_START) || line.includes(MESSAGE_END)),
	);
	return dirty ? lines.map((line) => line.replace(MESSAGE_MARKER_RE, "")) : lines;
}

/**
 * TuiAltScreen frame composition hook: strip markers first, then overlay the sticky bar on the top viewport row.
 * Runs before diff comparison so scrolling, hover highlighting, and jumps all diff cleanly.
 */
export function renderStickyPromptScreen(
	tui: any,
	screen: string[],
	layout: any,
	terminalWidth: number,
): string[] {
	const stripped = stripMessageMarkers(screen);
	const state = stickyState();
	const info = stickyPromptActive() ? computeStickyPrompt(tui, layout) : null;
	const sameTarget = Boolean(
		info && state.visible && state.row === info.row && state.jumpRow === info.jumpRow,
	);
	state.layout = layout;
	state.visible = Boolean(info);
	if (!info) {
		state.hovered = false;
		return stripped;
	}
	state.row = info.row;
	state.x = info.x;
	state.width = info.width;
	state.jumpRow = info.jumpRow;
	state.text = info.text;
	if (!sameTarget) state.hovered = false;
	if (info.row < 0 || info.row >= stripped.length) return stripped;
	const base = stripped[info.row] ?? "";
	if (isImageLine(base)) return stripped;
	const bar = stickyPromptBar(info.text, info.width, state.hovered, state.theme);
	const next = [...stripped];
	next[info.row] = compositeTuiLine(base, bar, info.x, info.width, terminalWidth);
	return next;
}

/** Whether both row and col fall inside the sticky bar drawn in this frame (scrollbar col is outside). */
export function stickyBarHit(tui: any, packet: SgrMousePacket): boolean {
	const state = stickyState();
	if (!stickyPromptActive() || !state.visible || state.layout !== tui?.currentLayout) return false;
	if (packet.row - 1 !== state.row) return false;
	const col = packet.col - 1;
	return col >= state.x && col < state.x + state.width;
}

/**
 * Whether pointer is over the sticky bar. Returns true so callers skip tool hover and avoid
 * double-highlighting the same row; requests a re-render itself on hover change (not tracked in hover.ts).
 */
export function updateStickyPromptHover(tui: any, packet: SgrMousePacket): boolean {
	const onBar = stickyBarHit(tui, packet);
	if (setStickyHovered(onBar)) tui.requestRender?.();
	return onBar;
}

/**
 * Consume presses on the top scrollbar track cell.
 * Passing it through makes Pi jump the thumb to the top of the track (session start),
 * which is easy to hit by mistake when the sticky bar occupies that row.
 * Never blocks when that cell is the thumb (dragging works) or when no scrollbar is visible.
 */
export function scrollbarTopTrackHit(tui: any, packet: SgrMousePacket): boolean {
	if (!stickyPromptActive()) return false;
	const state = stickyState();
	if (!state.visible || state.layout !== tui?.currentLayout) return false;
	const box = findScrollBox(tui?.currentLayout?.root, tui?.getPrimaryScrollView?.());
	const cell = scrollbarTopTrackCell(box);
	if (!cell) return false;
	// Intercept only on the sticky bar row, which covers whether that cell is track or thumb.
	return state.row === cell.row && packet.row - 1 === cell.row && packet.col - 1 === cell.col;
}

/** Click sticky bar: scroll viewport to the message start (whole block visible) and show jump-to-bottom button. */
export function handleStickyPromptClick(tui: any, packet: SgrMousePacket): boolean {
	const state = stickyState();
	if (scrollbarTopTrackHit(tui, packet)) return true;
	if (!stickyBarHit(tui, packet)) return false;
	const view = tui.getPrimaryScrollView?.();
	if (typeof view?.scrollTo === "function") {
		view.scrollTo(state.jumpRow, { disableFollow: true });
		if (view.isFollowingEnd === false && dockScrollButtonActive()) setScrollButtonVisible(true);
	}
	// Already at message header; invalidate this frame's sticky bar immediately until next frame recomputes.
	state.visible = false;
	state.hovered = false;
	tui.requestRender?.();
	return true;
}

type StickyPatch = {
	active: boolean;
	original: (...args: any[]) => any;
	installed: (...args: any[]) => any;
};

/**
 * Two patches installed by this module instance. Dispose must only touch the one
 * installed by this instance: on /reload the new instance may already own the slot
 * when the old shutdown arrives, so looking up the registry would disable the new patch.
 */
let markerPatch: StickyPatch | null = null;
let framePatch: StickyPatch | null = null;

/** Inject zero-width markers in UserMessageComponent.render (fullscreen only). */
export function installStickyPromptMarkerPatch(): void {
	const prototype = (UserMessageComponent as any)?.prototype;
	if (typeof prototype?.render !== "function") return;
	const previous = patchRegistry.get<StickyPatch>(STICKY_PROMPT_MARKER_PATCH);
	if (previous) previous.active = false;
	const original =
		previous && prototype.render === previous.installed ? previous.original : prototype.render;
	const patch: StickyPatch = {
		active: true,
		original,
		installed(this: any, width: number) {
			const lines = original.call(this, width);
			if (!patch.active || !isToolTuiFullscreen()) return lines;
			if (!Array.isArray(lines) || lines.length === 0) return lines;
			// Append at line end so leading OSC133 prefixes remain strippable downstream.
			lines[0] += MESSAGE_START;
			lines[lines.length - 1] += MESSAGE_END;
			return lines;
		},
	};
	prototype.render = patch.installed;
	patchRegistry.install(STICKY_PROMPT_MARKER_PATCH, patch);
	markerPatch = patch;
}

/** Wrap TuiAltScreen.compositeScrollToEndIndicator to composite the sticky bar. Returns whether installed. */
export function installStickyPromptFramePatch(): boolean {
	const prototype = (TuiAltScreen as any)?.prototype;
	if (typeof prototype?.compositeScrollToEndIndicator !== "function") return false;
	const previous = patchRegistry.get<StickyPatch>(STICKY_PROMPT_FRAME_PATCH);
	if (previous) previous.active = false;
	const original =
		previous && prototype.compositeScrollToEndIndicator === previous.installed
			? previous.original
			: prototype.compositeScrollToEndIndicator;
	const patch: StickyPatch = {
		active: true,
		original,
		installed(this: any, screen: string[], layout: any, width: number) {
			const result = original.call(this, screen, layout, width);
			if (!patch.active) return result;
			return renderStickyPromptScreen(this, result, layout, width);
		},
	};
	prototype.compositeScrollToEndIndicator = patch.installed;
	patchRegistry.install(STICKY_PROMPT_FRAME_PATCH, patch);
	framePatch = patch;
	return true;
}

export function installStickyPromptPatches(): void {
	// Markers require a consumer: skip injecting if the frame patch failed (e.g. upstream rename),
	// otherwise zero-width markers would be written to the terminal.
	if (installStickyPromptFramePatch()) installStickyPromptMarkerPatch();
}

export function disposeStickyPromptPatches(): void {
	disposeStickyPatch(
		STICKY_PROMPT_MARKER_PATCH,
		markerPatch,
		(UserMessageComponent as any)?.prototype,
		"render",
	);
	disposeStickyPatch(
		STICKY_PROMPT_FRAME_PATCH,
		framePatch,
		(TuiAltScreen as any)?.prototype,
		"compositeScrollToEndIndicator",
	);
	markerPatch = null;
	framePatch = null;
	resetStickyPromptState();
}

/** Stop only the patch we installed; if a newer instance took over, disabling the wrapper suffices without touching prototype or slot. */
function disposeStickyPatch(
	key: symbol,
	patch: StickyPatch | null,
	prototype: any,
	method: string,
): void {
	if (!patch) return;
	patch.active = false;
	if (!patchRegistry.owns(key, patch)) return;
	if (prototype && prototype[method] === patch.installed) prototype[method] = patch.original;
	patchRegistry.dispose(key, patch);
}
