import { TuiMainScreen } from "@earendil-works/pi-tui";
import { MAIN_SCREEN_DO_RENDER_PATCH, patchRegistry } from "./patch-keys.ts";

/**
 * Upstream 0.84+ exposes `tui` as a lazy Proxy (`createInteractiveTuiReference`):
 * reading a function property returns a fresh wrapper each time and resolves to the
 * current implementation only at call time. Capturing `doRender`/`render`/`handleInput`
 * through it resolves back to itself and causes infinite recursion, so any
 * "capture-and-wrap" patch must be skipped when a lazy Proxy is detected.
 */
export function isLazyProxyTui(tui: any): boolean {
	if (!tui || typeof tui !== "object") return false;
	const probe = tui.requestRender;
	return typeof probe === "function" && probe !== tui.requestRender;
}

/** The actual screen mode, independent of whether the host exposes a lazy Proxy. */
export function isFullscreenTui(tui: unknown): boolean {
	if (tui === null || typeof tui !== "object") return false;
	try {
		return (tui as { mode?: unknown }).mode === "fullscreen";
	} catch {
		// A renderer-switching or disposed host reference is not an active screen.
		return false;
	}
}

type MainScreenDoRenderPatch = {
	active: boolean;
	original: (lines: string[]) => string[];
	installed: (lines: string[]) => string[];
};

/**
 * In regular (`TuiMainScreen`) mode, `doRender` uses diff rendering: whenever the first
 * changed row falls above `previousViewportTop` (the region the terminal cannot rewrite in
 * scrollback), it must call `fullRender(true)` — `\x1b[2J\x1b[H\x1b[3J` clears the screen
 * and wipes the entire scrollback. In compact live-streaming turns, summary-line animations
 * and streaming body text render above the turn's tool-card/diff panel; once the diff panel
 * pushes content past screen height, every subsequent frame hits this branch, repeatedly
 * wiping scrollback, snapping the scrollbar, and pinning the viewport until output finishes.
 *
 * Since rows above the viewport cannot be rewritten anyway, the only options are "clear
 * scrollback and redraw all" or "leave old text in scrollback". We choose the latter:
 * `applyLineResets` is the last stage before diffing that receives the full frame, so we
 * align the above-viewport prefix of `previousLines` to the new frame. Diffing then sees
 * only the writable viewport and continues incremental updates, at the minor cost that
 * those scrollback lines keep their last actually written content.
 */
export function installMainScreenDoRenderPatch(): void {
	const prototype = TuiMainScreen.prototype as any;
	if (typeof prototype?.applyLineResets !== "function") return;
	const previous = patchRegistry.get<MainScreenDoRenderPatch>(MAIN_SCREEN_DO_RENDER_PATCH);
	if (previous) previous.active = false;
	const original =
		previous && prototype.applyLineResets === previous.installed
			? previous.original
			: prototype.applyLineResets;
	const patch: MainScreenDoRenderPatch = {
		active: true,
		original,
		installed(this: any, lines: string[]) {
			const result = original.call(this, lines);
			if (!patch.active) return result;
			const prev = this.previousLines;
			if (!Array.isArray(prev)) return result;
			const top = Math.min(
				Math.max(0, Math.floor(Number(this.previousViewportTop) || 0)),
				result.length,
			);
			for (let i = 0; i < top; i++) prev[i] = result[i];
			return result;
		},
	};
	prototype.applyLineResets = patch.installed;
	patchRegistry.install(MAIN_SCREEN_DO_RENDER_PATCH, patch);
}
