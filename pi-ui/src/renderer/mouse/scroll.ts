import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { config } from "../../config/config.ts";
import { isLazyProxyTui } from "../../utils/fullscreen-detect.ts";
import { keybindings } from "../../utils/keybindings.ts";
import {
	OFFICIAL_SCROLL_TO_END_KEY,
	patchRegistry,
	SCROLL_BUTTON_STATE_SLOT,
	TOOL_MOUSE_TUI_SLOT,
} from "../../utils/patch-keys.ts";
import { parseSgrMousePackets } from "./packets.ts";

const ZENTUI_PAGE_UP_INPUT = /^\x1b\[5;9(?::[12])?~$|^\x1b\[57421;9(?::[12])?u$|^\x1b\[1;6A$/;
const ZENTUI_PAGE_DOWN_INPUT = /^\x1b\[6;9(?::[12])?~$|^\x1b\[57422;9(?::[12])?u$|^\x1b\[1;6B$/;

patchRegistry.ensure(TOOL_MOUSE_TUI_SLOT, () => null);
export function getToolMouseTui(): any {
	return patchRegistry.get(TOOL_MOUSE_TUI_SLOT);
}
export function setToolMouseTui(tui: any): void {
	patchRegistry.install(TOOL_MOUSE_TUI_SLOT, tui);
}

type ScrollButtonState = {
	visible: boolean;
	hovered: boolean;
	widget: any;
	/** Number of transcript items (messages + tool cards) added while the button is visible. */
	newCount: number;
};
function scrollButtonState(): ScrollButtonState {
	return patchRegistry.ensure(SCROLL_BUTTON_STATE_SLOT, () => ({
		visible: false,
		hovered: false,
		widget: null,
		newCount: 0,
	}));
}
export function getScrollButtonVisible(): boolean {
	return scrollButtonState().visible;
}
export function getScrollButtonHovered(): boolean {
	return scrollButtonState().hovered;
}
export function getScrollButtonWidget(): any {
	return scrollButtonState().widget;
}
export function getScrollButtonNewCount(): number {
	return scrollButtonState().newCount;
}
export function setScrollButtonVisible(visible: boolean): void {
	const state = scrollButtonState();
	state.visible = visible;
	// Count is only active while scrolled away from bottom; reset when following, reverting copy to Jump to latest.
	if (!visible) state.newCount = 0;
}

/**
 * Record one new item added to the transcript (user/assistant message, tool card).
 * Accumulates only while the button is visible (scrolled away from bottom) and
 * requests a render so the label updates immediately.
 */
export function noteNewTranscriptItem(): void {
	const state = scrollButtonState();
	const tui = getToolMouseTui();
	if (nativeScrollTextEnabled(tui)) {
		syncOfficialScrollToEnd(tui);
		if (nativeScrollTextPatch && !isFullscreenAtBottom(tui)) {
			state.newCount += 1;
			tui.requestRender?.();
		}
		return;
	}
	if (!dockScrollButtonActive() || !state.visible || !tui) return;
	// Submitting a new message may snap back to bottom without scroll input: check live
	// follow state first so items arriving while following aren't counted as unread.
	if (isAtTranscriptBottom(tui)) {
		hideScrollButton(tui);
		return;
	}
	state.newCount += 1;
	tui.requestRender?.();
}

/** Returns whether hovered state changed (callers use this to decide whether to re-render). */
export function setScrollButtonHovered(hovered: boolean): boolean {
	if (hovered === scrollButtonState().hovered) return false;
	scrollButtonState().hovered = hovered;
	return true;
}

export function setScrollButtonWidget(widget: any): void {
	scrollButtonState().widget = widget;
}

/** Full reset on teardown (visible/hovered/widget/sync schedule). */
export function resetScrollButtonState(): void {
	scrollButtonState().visible = false;
	scrollButtonState().hovered = false;
	scrollButtonState().widget = null;
	scrollButtonState().newCount = 0;
	scrollButtonSyncScheduled = false;
}

let scrollButtonSyncScheduled = false;

// Interaction switch depends only on config mode: previously branched on isLazyProxyTui(toolMouseTui)
// where both branches were always true (0.84+ lazy Proxy makes that check irrelevant), collapsed to one condition.
export function toolMouseInteractionActive(): boolean {
	return config.mode !== "off";
}

/** Only dock mode uses the extension's dedicated row; native or ccstyle off hands back to Pi's overlay. */
export function dockScrollButtonActive(): boolean {
	return toolMouseInteractionActive() && config.scrollButtonMode === "dock";
}

/** Check for lazy-Proxy official fullscreen (TuiAltScreen). */
export function fullscreenLazyTui(tui: any): boolean {
	return isLazyProxyTui(tui) && tui.mode === "fullscreen";
}

/** Disable pi 0.85 Jump to latest overlay to avoid stacking two overlays with our dock button. */
export function disableOfficialScrollToEnd(tui: any): void {
	if (!tui) return;
	const current = tui.scrollToEndIndicator;
	if (typeof current !== "function") return;
	// Store original inside an object so the lazy Proxy doesn't re-wrap a function property.
	if (!tui[OFFICIAL_SCROLL_TO_END_KEY]) {
		tui[OFFICIAL_SCROLL_TO_END_KEY] = { original: current };
	}
	tui.scrollToEndIndicator = undefined;
}

/** Restore the official overlay on /ccstyle off or teardown. */
export function restoreOfficialScrollToEnd(tui: any): void {
	if (!tui) return;
	const original = tui[OFFICIAL_SCROLL_TO_END_KEY]?.original;
	if (typeof original === "function") tui.scrollToEndIndicator = original;
	tui[OFFICIAL_SCROLL_TO_END_KEY] = undefined;
}

/** Replace official overlay in dock mode; keep native overlay with dock copy in native mode; restore Pi default on off. */
export function syncOfficialScrollToEnd(tui: any): void {
	if (!nativeScrollTextEnabled(tui)) restoreNativeScrollIndicatorText();
	if (dockScrollButtonActive()) {
		disableOfficialScrollToEnd(tui);
		return;
	}
	restoreOfficialScrollToEnd(tui);
	if (nativeScrollTextEnabled(tui)) {
		// Reset once when leaving dock; subsequent native renders preserve the shared count.
		if (getScrollButtonVisible()) setScrollButtonVisible(false);
		setScrollButtonHovered(false);
		syncNativeScrollIndicatorText(tui);
		return;
	}
	setScrollButtonVisible(false);
	setScrollButtonHovered(false);
}

/** Tracks only the label patch; dock visibility, shortcuts, and native overlay toggle keep their existing paths. */
let nativeScrollTextPatch: { renderer: any; original: () => string } | undefined;

function nativeScrollTextEnabled(tui: any): boolean {
	return (
		toolMouseInteractionActive() && config.scrollButtonMode === "native" && fullscreenLazyTui(tui)
	);
}

/** Restore Pi's original callback when the widget is destroyed or leaving native mode. */
export function restoreNativeScrollIndicatorText(): void {
	if (!nativeScrollTextPatch) return;
	const { renderer, original } = nativeScrollTextPatch;
	renderer.scrollToEndIndicator = original;
	nativeScrollTextPatch = undefined;
	scrollButtonState().newCount = 0;
}

function syncNativeScrollIndicatorText(tui: any): void {
	// Pi's stable Proxy rebinds captured methods; fetch the text callback from the real renderer.
	const renderer = tui.valueOf();
	if (nativeScrollTextPatch?.renderer !== renderer) restoreNativeScrollIndicatorText();
	if (!nativeScrollTextPatch) {
		const original = renderer.scrollToEndIndicator;
		if (typeof original !== "function") return;
		nativeScrollTextPatch = { renderer, original };
		renderer.scrollToEndIndicator = () =>
			original.call(renderer).replace("Jump to latest message", scrollButtonText());
	}
	if (isFullscreenAtBottom(renderer)) scrollButtonState().newCount = 0;
}

/** Official fullscreen: whether transcript is following the bottom (button hide condition). */
export function isFullscreenAtBottom(tui: any): boolean {
	const following = tui.isFollowingOutput ?? tui.getPrimaryScrollView?.()?.isFollowingEnd ?? true;
	return Boolean(following);
}

function isScrollNavigationInput(data: string): boolean {
	if (
		matchesKey(data, "pageUp") ||
		matchesKey(data, "pageDown") ||
		ZENTUI_PAGE_UP_INPUT.test(data) ||
		ZENTUI_PAGE_DOWN_INPUT.test(data) ||
		// Scrollable keys for the official fullscreen viewport (half-page/prompt/top/bottom).
		[
			"tui.altScreen.pageUp",
			"tui.altScreen.pageDown",
			"tui.altScreen.halfPageUp",
			"tui.altScreen.halfPageDown",
			"tui.altScreen.previousPrompt",
			"tui.altScreen.nextPrompt",
			"tui.altScreen.top",
			"tui.altScreen.bottom",
		].some((key) => keybindings().matches(data, key))
	) {
		return true;
	}
	const packets = parseSgrMousePackets(data);
	return Boolean(
		packets?.some((packet) => {
			const baseButton = packet.code & ~(4 | 8 | 16 | 32);
			return packet.final === "M" && (baseButton === 64 || baseButton === 65);
		}),
	);
}

function isAtTranscriptBottom(tui: any): boolean {
	// Lazy-Proxy fullscreen: official viewport tracks bottom state via isFollowingOutput.
	if (fullscreenLazyTui(tui)) return isFullscreenAtBottom(tui);
	return true;
}

export function hideScrollButton(tui: any): void {
	const changed = getScrollButtonVisible() || getScrollButtonHovered();
	setScrollButtonVisible(false);
	setScrollButtonHovered(false);
	if (changed) tui.requestRender?.();
}

export function scheduleScrollButtonSync(tui: any, data: string): void {
	if (
		!fullscreenLazyTui(tui) ||
		!dockScrollButtonActive() ||
		!isScrollNavigationInput(data) ||
		scrollButtonSyncScheduled
	)
		return;
	scrollButtonSyncScheduled = true;
	const previousLines = tui.previousLines;
	const check = (attempt: number) => {
		scrollButtonSyncScheduled = false;
		if (getToolMouseTui() !== tui || !dockScrollButtonActive()) return;
		// Pi renders on its own frame timer. Inspect the resulting viewport before
		// showing the button so empty or non-scrollable transcripts never flash it.
		const rendered = tui.previousLines !== previousLines;
		// In fullscreen, isFollowingOutput is immediate; no need to wait for an official frame render.
		if (!rendered && attempt < 4 && !fullscreenLazyTui(tui)) {
			scrollButtonSyncScheduled = true;
			const timer = setTimeout(() => check(attempt + 1), 16);
			if (typeof timer === "object" && timer !== null && "unref" in timer) {
				(timer as { unref: () => void }).unref();
			}
			return;
		}
		const nextVisible = !isAtTranscriptBottom(tui);
		if (nextVisible !== getScrollButtonVisible()) {
			setScrollButtonVisible(nextVisible);
			tui.requestRender?.();
		}
	};
	process.nextTick(() => check(0));
}

export function updateScrollButtonFromInput(tui: any, data: string): void {
	if (!fullscreenLazyTui(tui) || !dockScrollButtonActive()) return;
	if (matchesKey(data, "enter") || matchesKey(data, "return")) hideScrollButton(tui);
}

/** Prompt to jump to bottom when no new items; otherwise show the accumulated count. */
function scrollButtonText(): string {
	const count = getScrollButtonNewCount();
	if (count <= 0) return "Jump to latest";
	return `${count} new message${count === 1 ? "" : "s"}`;
}

export function renderScrollButton(width: number, theme: any): string[] {
	if (
		!dockScrollButtonActive() ||
		!getScrollButtonVisible() ||
		!fullscreenLazyTui(getToolMouseTui())
	)
		return [];
	// Subtle dim text by default, brightening on hover; shortcuts still work without crowding this line.
	const label = theme.fg(getScrollButtonHovered() ? "text" : "dim", `${scrollButtonText()} ↓`);
	// Right-aligned with 2 columns of breathing room; truncate from left when narrow.
	const rendered = truncateToWidth(label, width, "…");
	const leftPad = Math.max(0, width - visibleWidth(rendered) - 2);
	return [`${" ".repeat(leftPad)}${rendered}`];
}
