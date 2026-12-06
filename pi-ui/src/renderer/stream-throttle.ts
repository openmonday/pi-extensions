/**
 * Streaming render throttle.
 *
 * Pi's interactive layer calls `AssistantMessageComponent.updateContent()` on every
 * `message_update`. 1.4 `clear()`s the content container and constructs `new Markdown(...)`,
 * so Markdown's instance cache never hits; 1.5 reuses the markdown slot, yet every token
 * still runs `setText()` and re-lexes/wraps/measures the whole block (upstream issue
 * #6665 only fixed instance reuse). The safest fallback on the extension side is still
 * coalescing intermediate frames to ~10fps:
 *
 * - `isStreaming !== true` always passes straight through (`message_end` unconditionally does final render);
 * - Intermediate streaming frames coalesce by `config.streamThrottleMs`, with a trailing timer
 *   flush so pauses or stream ends never stall on stale content;
 * - Two-tier cadence: normal interval coalescing; when backlog exceeds 8 frames, enter a 250ms
 *   catch-up window and drain immediately before returning to normal interval (simplified Codex Smooth/CatchUp);
 * - Only throttles `updateContent`; tool-call recognition happens in Pi's `message_update` branch,
 *   bypassing this wrapper, so no tool calls are dropped.
 *
 * `streamThrottleMs = 0` disables throttling completely. Hot-path benchmarks on 1.5 still show:
 * 40-frame long reply unthrottled ~244ms vs default 100ms throttle ~48ms.
 */

import { getAssistantMessagePrototype } from "../compat/pi-internals.ts";
import { config } from "../config/config.ts";
import {
	PATCH_NAME_KEY,
	PROTOTYPE_ORIGINAL_KEY,
	patchRegistry,
	STREAM_THROTTLE_PATCH,
} from "../utils/patch-keys.ts";

type UpdateContent = (message: any, isStreaming?: boolean) => void;

type ThrottleState = {
	/** Timestamp of the last actual render (driven by synthetic clock in tests). */
	last: number;
	initialized: boolean;
	timer: ReturnType<typeof setTimeout> | null;
	pending: any;
	/** Frames coalesced since the last render, used for two-tier throttling. */
	dropped: number;
	/** Catch-up deadline; renders immediately without waiting during this window. */
	catchUpUntil: number;
};

/** Backlog threshold beyond which catch-up activates (simplified Codex Smooth/CatchUp). */
const CATCH_UP_PENDING_FRAMES = 8;
/** Catch-up duration: drain backlog quickly, then return to normal interval. */
const CATCH_UP_HOLD_MS = 250;

const states = new WeakMap<object, ThrottleState>();
let now: () => number = () => performance.now();
/** Disabled by default under node:test to preserve existing streaming test timing; tests/benches opt in. */
let forceEnabledForTests = false;

/** For tests/benchmarks only: override clock (pass null to restore performance.now). */
export function _setStreamThrottleClock(fn: (() => number) | null): void {
	now = fn ?? (() => performance.now());
}

/** For tests/benchmarks only: disabled in tests by default; opt in before installing patch. */
export function _setStreamThrottleEnabledForTests(value: boolean): void {
	forceEnabledForTests = value;
}

function throttleMs(): number {
	if (!forceEnabledForTests && process.env.NODE_TEST_CONTEXT !== undefined) return 0;
	const value = config.streamThrottleMs;
	return Number.isFinite(value) && value > 0 ? value : 0;
}

function stateOf(component: object): ThrottleState {
	let state = states.get(component);
	if (!state) {
		state = {
			last: 0,
			initialized: false,
			timer: null,
			pending: undefined,
			dropped: 0,
			catchUpUntil: 0,
		};
		states.set(component, state);
	}
	return state;
}

function cancelPending(state: ThrottleState): void {
	if (state.timer) clearTimeout(state.timer);
	state.timer = null;
	state.pending = undefined;
}

export type StreamThrottleHooks = { dispose(): void };

/**
 * Install the throttle wrapper. Must run after compact-mode / compact-thinking /
 * dotted-paragraphs so it sits outermost; reinstalling disposes any prior wrapper first.
 */
export function installStreamThrottle(): StreamThrottleHooks {
	const prototype = getAssistantMessagePrototype();
	if (!prototype) return { dispose() {} };

	const previous = patchRegistry.get<StreamThrottleHooks & { active: boolean }>(
		STREAM_THROTTLE_PATCH,
	);
	if (previous) previous.dispose();

	const downstream = prototype.updateContent as UpdateContent;
	if (typeof downstream !== "function") {
		return { dispose() {} };
	}

	const patch: StreamThrottleHooks & { active: boolean } = {
		active: true,
		dispose() {
			patch.active = false;
			if (prototype.updateContent === installed) prototype.updateContent = downstream;
			patchRegistry.dispose(STREAM_THROTTLE_PATCH, patch);
		},
	};

	const installed = function (this: any, message: any, isStreaming?: boolean): void {
		if (!patch.active) {
			downstream.call(this, message, isStreaming);
			return;
		}

		// Non-streaming frames (final, hover/expand, theme switch) must render immediately.
		if (isStreaming !== true) {
			const state = states.get(this);
			if (state) {
				cancelPending(state);
				state.dropped = 0;
				state.catchUpUntil = 0;
			}
			downstream.call(this, message, isStreaming);
			return;
		}

		const interval = throttleMs();
		if (interval <= 0) {
			downstream.call(this, message, true);
			return;
		}

		const state = stateOf(this);
		const at = now();
		const due = !state.initialized || at - state.last >= interval;
		const inCatchUp = state.initialized && at < state.catchUpUntil;
		const backlog =
			state.initialized && !due && (inCatchUp || state.dropped >= CATCH_UP_PENDING_FRAMES);
		// Normal interval elapsed or backlog too large: render immediately. Only extend catch-up once
		// so continuous streaming does not stay stuck rendering every frame.
		if (due || backlog) {
			cancelPending(state);
			state.initialized = true;
			state.last = at;
			state.dropped = 0;
			if (backlog && !inCatchUp) state.catchUpUntil = at + CATCH_UP_HOLD_MS;
			downstream.call(this, message, true);
			return;
		}

		// Intermediate frame: keep only latest message and flush when the window elapses.
		state.dropped += 1;
		state.pending = message;
		if (state.timer) return;
		const delay = Math.max(0, interval - (at - state.last));
		state.timer = setTimeout(() => {
			state.timer = null;
			const pending = state.pending;
			state.pending = undefined;
			if (!patch.active || pending === undefined) return;
			state.last = now();
			state.dropped = 0;
			downstream.call(this, pending, true);
		}, delay);
		state.timer.unref?.();
	};

	prototype.updateContent = installed;
	// Same as dotted-paragraphs: let a later compact-thinking reach original via this key so
	// shutdown restoration does not stop at the throttle wrapper (no longer in the active chain).
	(installed as any)[PROTOTYPE_ORIGINAL_KEY] =
		(downstream as any)?.[PROTOTYPE_ORIGINAL_KEY] ?? downstream;
	(installed as any)[PATCH_NAME_KEY] = "stream-throttle";
	patchRegistry.install(STREAM_THROTTLE_PATCH, patch);
	return patch;
}
