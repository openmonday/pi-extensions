import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Loader, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { config } from "../../config/config.ts";
import { formatDuration, formatTokens } from "../../utils/format.ts";
import { interruptShortcutText } from "../../utils/key-hints.ts";
import { createTokenSmoother } from "../../utils/token-smoothing.ts";
import { hexToFgAnsi, RESET } from "./spinner/color.ts";
import {
	loaderDebugStats,
	logSpinnerError,
	logSpinnerInstall,
	spinnerLog,
} from "./spinner/debug.ts";
import { readSpinnerSettings, spinnerModuleEnabled } from "./spinner/settings.ts";
import { colorSweep, getShimmerIntervalMs, resolveShimmerColors } from "./spinner/shimmer.ts";
import {
	claimTickerGeneration,
	isStaleTickerGeneration,
	subscribeShimmer,
	subscribeTicker,
} from "./spinner/ticker.ts";
import { pickVerb } from "./spinner/verbs.ts";
import {
	carryTokenRate,
	lastTokenAt,
	markFirstToken,
	pauseTokenRate,
	recordProviderUsage,
	resetTokenRate,
	resumeTokenRate,
	sampleTokenDelta,
	startMessageSegment,
} from "./token-rate.ts";

type ContentBlock = {
	type?: unknown;
	text?: unknown;
	thinkingSignature?: { body?: unknown };
};

type StreamMessage = {
	content?: unknown;
	usage?: { output?: unknown };
};

/** Visible text/thinking length per content index; missing indices remain sparse holes. */
function textBlockLengths(message: StreamMessage): number[] {
	const content = message.content;
	if (!Array.isArray(content)) return [];
	const lengths: number[] = [];
	for (let index = 0; index < content.length; index++) {
		const block = content[index] as ContentBlock;
		if (block?.type === "text" && typeof block.text === "string") {
			lengths[index] = block.text.length;
		} else if (block?.type === "thinking" && block.thinkingSignature?.body) {
			lengths[index] = (block.thinkingSignature.body as string).length;
		}
	}
	return lengths;
}

function outputUsage(message: StreamMessage): number {
	const value = Number(message?.usage?.output);
	return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

type WorkingUi = {
	setWorkingMessage(message?: string): void;
};

// ---------------------------------------------------------------------------
// Theme-adaptive spinner colors: verb + status + glyph.
// `#rrggbb` literals bypass theme lookup; theme keys resolve against the
// active Pi theme (verb → accent, status → muted). Resolution re-runs only
// on settings change or theme swap, never per tick.
// ---------------------------------------------------------------------------

// Fallback before a theme resolves: Claude orange (#d77757), matching cc-dark/cc-light `accent`.
let CLAUDE_ORANGE = "\u001B[38;2;215;119;87m";
let STATUS_DIM = "\u001B[38;2;153;153;153m";
let GLYPH_COLOR: string | null = null;

const _DEFAULT_CLAUDE_ORANGE = CLAUDE_ORANGE;
const _DEFAULT_STATUS_DIM = STATUS_DIM;

let _themeColorsCacheTheme: unknown = null;
let _themeColorsLastAdaptive: boolean | null = null;
let _themeColorsLastVerbKey: string | null = null;
let _themeColorsLastStatusKey: string | null = null;
let _themeColorsLastGlyphKey: string | null = null;

function resolveThemeColor(theme: any, key: string, fallbackKey: string): string | null {
	if (!theme || typeof theme.getFgAnsi !== "function") return null;
	try {
		const v = theme.getFgAnsi(key);
		if (typeof v === "string" && v.length > 0) return v;
	} catch {
		/* ignore */
	}
	if (fallbackKey !== key) {
		try {
			const v = theme.getFgAnsi(fallbackKey);
			if (typeof v === "string" && v.length > 0) return v;
		} catch {
			/* ignore */
		}
	}
	return null;
}

function applyThemeColors(theme: any): void {
	const { adaptive, verbColor, statusColor, glyphColor } = readSpinnerSettings();

	// Respond to runtime toggles without restarting pi.
	const settingsChanged =
		_themeColorsLastAdaptive !== adaptive ||
		_themeColorsLastVerbKey !== verbColor ||
		_themeColorsLastStatusKey !== statusColor ||
		_themeColorsLastGlyphKey !== glyphColor;
	if (settingsChanged) {
		_themeColorsLastAdaptive = adaptive;
		_themeColorsLastVerbKey = verbColor;
		_themeColorsLastStatusKey = statusColor;
		_themeColorsLastGlyphKey = glyphColor;
		_themeColorsCacheTheme = null;
		if (!adaptive) {
			CLAUDE_ORANGE = _DEFAULT_CLAUDE_ORANGE;
			STATUS_DIM = _DEFAULT_STATUS_DIM;
		}
	}

	const glyphHex = glyphColor ? hexToFgAnsi(glyphColor) || null : null;
	const verbHex = verbColor ? hexToFgAnsi(verbColor) || null : null;
	const statusHex = statusColor ? hexToFgAnsi(statusColor) || null : null;

	if (!glyphColor) GLYPH_COLOR = null;
	else if (glyphHex) GLYPH_COLOR = glyphHex;
	if (verbHex) CLAUDE_ORANGE = verbHex;
	if (statusHex) STATUS_DIM = statusHex;

	const liveTheme = theme && adaptive ? theme : null;
	if (_themeColorsCacheTheme === liveTheme) return;
	_themeColorsCacheTheme = liveTheme;
	if (!liveTheme) return;

	if (!verbHex) {
		const verb = resolveThemeColor(liveTheme, verbColor, "accent");
		if (verb) CLAUDE_ORANGE = verb;
	}
	if (!statusHex) {
		const status = resolveThemeColor(liveTheme, statusColor, "muted");
		if (status) STATUS_DIM = status;
	}
	if (glyphColor && !glyphHex) {
		const glyph = resolveThemeColor(liveTheme, glyphColor, glyphColor);
		if (glyph) GLYPH_COLOR = glyph;
	}
}

// ---------------------------------------------------------------------------
// Loader glyph patch — Claude-style ping-pong glyphs, phase-synced with the
// verb shimmer. Per-Loader generation counters retire stale ticks.
// ---------------------------------------------------------------------------

const LOADER_LAST_TEXT = Symbol.for("pi-claude-code:spinner-loader-last-text");
const LOADER_ACTIVE = Symbol.for("pi-claude-code:spinner-loader-active");
const LOADER_GENERATION = Symbol.for("pi-claude-code:spinner-loader-generation");
const ACTIVE_UI_SYMBOL = Symbol.for("pi-claude-code:spinner-active-ui");

const RAW_ANSI_RE = /\u001B\[[0-9;]*m/;

function getDefaultSpinnerCharacters(): string[] {
	if (process.env.TERM === "xterm-ghostty") {
		return ["·", "✢", "✳", "✶", "✻", "✽"];
	}
	return process.platform === "darwin"
		? ["·", "✢", "✳", "✶", "✻", "✽"]
		: ["·", "✢", "*", "✶", "✻", "✽"];
}

const SPINNER_CHARS = getDefaultSpinnerCharacters();
const OB_FRAMES = [...SPINNER_CHARS, ...[...SPINNER_CHARS].reverse()];

// Shared phase for glyph↔verb sync — both start from same origin each turn.
let shimmerOriginMs = 0;
let sharedGlyphFrame = 0;

function unrefTimer(timer: ReturnType<typeof setTimeout> | null | undefined): void {
	(timer as any)?.unref?.();
}

function stopLoaderIfUiStopped(loader: any): boolean {
	if (!loader?.ui || !(loader.ui as any).stopped) return false;
	loader.stop?.();
	return true;
}

(Loader.prototype as any).updateDisplay = function patchedUpdateDisplay() {
	loaderDebugStats.updates++;
	loaderDebugStats.lastUpdateAt = Date.now();
	if (stopLoaderIfUiStopped(this)) return;
	sharedGlyphFrame = (this.currentFrame ?? 0) % OB_FRAMES.length;
	const frame = OB_FRAMES[sharedGlyphFrame];
	const message =
		typeof this.message === "string" && RAW_ANSI_RE.test(this.message)
			? this.message
			: this.messageColorFn(this.message);
	const coloredFrame = GLYPH_COLOR ? `${GLYPH_COLOR}${frame}${RESET}` : this.spinnerColorFn(frame);
	const nextText = `${coloredFrame} ${message}`;
	if ((this as any)[LOADER_LAST_TEXT] === nextText) return;
	(this as any)[LOADER_LAST_TEXT] = nextText;
	this.setText(nextText);
	if (this.ui && !(this.ui as any).stopped) {
		(globalThis as any)[ACTIVE_UI_SYMBOL] = this.ui;
		this.ui.requestRender();
	}
};

Loader.prototype.start = function patchedStart() {
	loaderDebugStats.starts++;
	loaderDebugStats.lastStartAt = Date.now();
	this.stop();
	(this as any)[LOADER_ACTIVE] = true;
	const generation = ((this as any)[LOADER_GENERATION] ?? 0) + 1;
	(this as any)[LOADER_GENERATION] = generation;
	delete (this as any)[LOADER_LAST_TEXT];
	// Align glyph phase with verb shimmer origin so both start at 0 together.
	if (shimmerOriginMs) (this as any).currentFrame = 0;
	sharedGlyphFrame = (this as any).currentFrame ?? 0;
	(this as any).updateDisplay();
	if (OB_FRAMES.length <= 1 || stopLoaderIfUiStopped(this)) return;
	// Shared 90ms ticker drives glyph at 180ms cadence (2 ticks).
	let ticks = 0;
	const unsub = subscribeTicker(() => {
		if (
			(this as any)[LOADER_ACTIVE] !== true ||
			(this as any)[LOADER_GENERATION] !== generation ||
			stopLoaderIfUiStopped(this)
		) {
			unsub();
			(this as any)._tickerUnsub = null;
			return;
		}
		ticks++;
		if (ticks % 2 !== 0) return;
		(this as any).currentFrame = ((this as any).currentFrame + 1) % OB_FRAMES.length;
		sharedGlyphFrame = (this as any).currentFrame;
		(this as any).updateDisplay();
	});
	(this as any)._tickerUnsub = unsub;
	(this as any).intervalId = null;
};

Loader.prototype.stop = function patchedStop() {
	loaderDebugStats.stops++;
	loaderDebugStats.lastStopAt = Date.now();
	(this as any)[LOADER_ACTIVE] = false;
	(this as any)[LOADER_GENERATION] = ((this as any)[LOADER_GENERATION] ?? 0) + 1;
	if ((this as any)._tickerUnsub) {
		try {
			(this as any)._tickerUnsub();
		} catch {
			/* ignore */
		}
		(this as any)._tickerUnsub = null;
	}
	if ((this as any).intervalId) {
		clearTimeout((this as any).intervalId);
		(this as any).intervalId = null;
	}
};

// ---------------------------------------------------------------------------
// Working message: `Crafting… (Reading 2 files · esc to interrupt · ↓ 1.4k tokens)`
// Duration and tok/s have been consolidated into the turn summary line (agent-summary).
// ---------------------------------------------------------------------------

/** Format elapsed ms as compact duration; sub-second shows "0s" (working footer). */
function formatWorkingDuration(ms: number): string {
	return formatDuration(ms) || "0s";
}

function statusText(text: string): string {
	return `${STATUS_DIM}${text}${RESET}`;
}

/** How long to preserve "thought for Ns" across turns. */
const THOUGHT_DISPLAY_MS = 3_500;

/** Minimum thinking duration before showing "thought for Ns". */
const MIN_THINKING_SHOW_MS = 100;

/** Completion message linger. */
const TURN_COMPLETION_MS = 2_500;

/** Appends a stalled hint to the working line after this much time with no active tools or token activity. */
const STALL_AFTER_MS = 30_000;

/**
 * Claude-style working row with verb shimmer. Replaces Pi's default
 * `Working...` while a turn runs; gated by `enableWorkingMessage` in config.
 * Token counts also feed upstream `token-rate` (same estimate -> provider usage source) for the footer rate chip.
 */
export default function (pi: ExtensionAPI): void {
	const spinnerEnabled = spinnerModuleEnabled();
	logSpinnerInstall({ spinnerEnabled });
	if (!spinnerEnabled) return;
	// 0 = not yet bound to a session (e.g. factory instance during project-trust preflight).
	// Claim generation only on `session_start`; see spinner/ticker.ts for details.
	let tickerGeneration = 0;
	let agentStartTime = 0;
	let turnStartTime = 0;
	let completionTimer: ReturnType<typeof setTimeout> | null = null;
	let thoughtStatusTimer: ReturnType<typeof setTimeout> | null = null;
	let currentVerb = "";
	let responseLength = 0;
	let responseTextBlockLengths: number[] = [];
	let providerOutputTokens = 0;
	// Smooth counter for the working-row token chip: providers emit 40-110 chars (~10-30 tokens)
	// at a time, which jumps if shown raw. Cache a displayed value and ease toward the real count per frame.
	const tokenSmoother = createTokenSmoother();
	let thinkingStatus: "thinking" | number /* duration ms */ | null = null;
	let thinkingStartTime = 0;
	let thoughtForSetAt = 0;
	let activeTurnId = 0;
	let turnActive = false;
	let lastWorkingMessage: string | null = null;
	let activeCtx: { ui: WorkingUi & { theme?: unknown }; hasUI: boolean } | null = null;
	const activeTools = new Map<string, string>();
	let startupProgress = false;

	// --- diagnostics (temporary; see spinner/debug.ts) ----------------------
	let turnStartedAt = 0;
	let lastTickAt = 0;
	let lastChangeAt = 0;
	let lastEvent = "install";
	let lastVisibleMessage = "";
	let lastFrame = 0;
	let tickCount = 0;
	let syncAttempts = 0;
	let syncChanged = 0;
	let syncSame = 0;
	let syncNoUi = 0;
	let syncSetErrors = 0;
	let tickErrors = 0;
	let loopStarts = 0;
	let loopStops = 0;
	let stallLogged = false;
	let lastStallLogAt = 0;
	let errorBurstLogged = false;
	let loaderPatchMissingLogged = false;
	const heartbeatPrev = {
		ticks: 0,
		attempts: 0,
		changed: 0,
		same: 0,
		noUi: 0,
		errors: 0,
		loaderUpdates: loaderDebugStats.updates,
	};

	const plain = (text: string): string => text.replace(/\u001B\[[0-9;]*m/g, "");
	const tail = (text: string, max = 100): string => {
		const visible = plain(text);
		return visible.length > max ? visible.slice(-max) : visible;
	};

	function debugState(extra: Record<string, unknown> = {}): Record<string, unknown> {
		const now = Date.now();
		return {
			generation: tickerGeneration,
			turnActive,
			loop: Boolean(shimmerUnsub),
			turnAgeMs: turnStartedAt ? now - turnStartedAt : null,
			tickAgeMs: lastTickAt ? now - lastTickAt : null,
			changeAgeMs: lastChangeAt ? now - lastChangeAt : null,
			verb: currentVerb,
			frame: Number(lastFrame.toFixed(2)),
			activeTools: activeTools.size,
			lastEvent,
			visible: lastVisibleMessage,
			ticks: tickCount,
			changed: syncChanged,
			same: syncSame,
			noUi: syncNoUi,
			setErrors: syncSetErrors,
			tickErrors,
			loopStarts,
			loopStops,
			loader: {
				starts: loaderDebugStats.starts,
				stops: loaderDebugStats.stops,
				updates: loaderDebugStats.updates,
				updateAgeMs: loaderDebugStats.lastUpdateAt ? now - loaderDebugStats.lastUpdateAt : null,
			},
			...extra,
		};
	}

	function debugEvent(name: string, extra: Record<string, unknown> = {}): void {
		lastEvent = name;
		spinnerLog(name, { ...debugState(), ...extra });
	}

	const installedAt = Date.now();
	const heartbeatTimer = setInterval(() => {
		if (tickerGeneration !== 0 && isStaleTickerGeneration(tickerGeneration)) {
			clearInterval(heartbeatTimer);
			return;
		}
		const now = Date.now();
		if (
			!loaderPatchMissingLogged &&
			turnActive &&
			syncChanged > 0 &&
			loaderDebugStats.updates === 0
		) {
			loaderPatchMissingLogged = true;
			spinnerLog("loader_patch_missing", {
				note: "Loader.prototype patch has not run; extension pi-tui differs from host pi-tui",
				...debugState(),
			});
		}
		// Skip heartbeats while idle; keep only active-working and post-completion windows.
		if (!turnActive && !completionTimer && now - (lastChangeAt || installedAt) > 10_000) return;
		spinnerLog("heartbeat", {
			generation: tickerGeneration,
			turnActive,
			loop: Boolean(shimmerUnsub),
			turnAgeMs: turnStartedAt ? now - turnStartedAt : null,
			tickAgeMs: lastTickAt ? now - lastTickAt : null,
			changeAgeMs: lastChangeAt ? now - lastChangeAt : null,
			verb: currentVerb,
			frame: Number(lastFrame.toFixed(2)),
			activeTools: activeTools.size,
			lastEvent,
			visible: lastVisibleMessage,
			window: {
				ticks: tickCount - heartbeatPrev.ticks,
				attempts: syncAttempts - heartbeatPrev.attempts,
				changed: syncChanged - heartbeatPrev.changed,
				same: syncSame - heartbeatPrev.same,
				noUi: syncNoUi - heartbeatPrev.noUi,
				tickErrors: tickErrors - heartbeatPrev.errors,
				loaderUpdates: loaderDebugStats.updates - heartbeatPrev.loaderUpdates,
			},
			totals: {
				ticks: tickCount,
				attempts: syncAttempts,
				changed: syncChanged,
				same: syncSame,
				noUi: syncNoUi,
				setErrors: syncSetErrors,
				tickErrors,
				loopStarts,
				loopStops,
			},
			loader: {
				starts: loaderDebugStats.starts,
				stops: loaderDebugStats.stops,
				updates: loaderDebugStats.updates,
				updateAgeMs: loaderDebugStats.lastUpdateAt ? now - loaderDebugStats.lastUpdateAt : null,
			},
			rssMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
		});
		heartbeatPrev.ticks = tickCount;
		heartbeatPrev.attempts = syncAttempts;
		heartbeatPrev.changed = syncChanged;
		heartbeatPrev.same = syncSame;
		heartbeatPrev.noUi = syncNoUi;
		heartbeatPrev.errors = tickErrors;
		heartbeatPrev.loaderUpdates = loaderDebugStats.updates;
	}, 1_000);
	unrefTimer(heartbeatTimer);

	// Independent watchdog: records stalled working state even if the shimmer subscription has died.
	const stallTimer = setInterval(() => {
		if (tickerGeneration !== 0 && isStaleTickerGeneration(tickerGeneration)) {
			clearInterval(stallTimer);
			return;
		}
		if (!turnActive) {
			stallLogged = false;
			return;
		}
		const now = Date.now();
		const gap = lastTickAt ? now - lastTickAt : turnStartedAt ? now - turnStartedAt : 0;
		const noSubscription = !shimmerUnsub;
		if (!noSubscription && gap <= 500) {
			if (stallLogged) {
				spinnerLog("stall_cleared", debugState({ gapMs: gap }));
				stallLogged = false;
			}
			return;
		}
		if (stallLogged && now - lastStallLogAt < 5_000) return;
		stallLogged = true;
		lastStallLogAt = now;
		spinnerLog(
			"stall",
			debugState({ reason: noSubscription ? "no-subscription" : "tick-gap", gapMs: gap }),
		);
	}, 250);
	unrefTimer(stallTimer);
	// ------------------------------------------------------------------------

	function tokenCount(): number {
		// True target value (side-effect free): event handlers use it to detect stepping off 0.
		return providerOutputTokens || Math.max(0, Math.round(responseLength / 4));
	}

	/**
	 * Smoothed count for displaying on the working row. Advance the easing clock only here so
	 * reading the target in event handlers does not perturb easing timestamps.
	 */
	function displayTokenCount(now = Date.now()): number {
		return tokenSmoother.next(tokenCount(), now);
	}

	function toolLabel(toolName: unknown): string {
		if (toolName === "read") return "Reading";
		if (toolName === "bash") return "Running";
		return "Working";
	}

	function activitySuffix(): string {
		const counts = new Map<string, number>();
		for (const name of activeTools.values()) counts.set(name, (counts.get(name) ?? 0) + 1);
		const parts = [...counts].map(
			([name, count]) =>
				`${name} ${count} ${name === "Reading" ? "file" : name === "Running" ? "shell command" : "tool"}${count === 1 ? "" : "s"}`,
		);
		return parts.length > 0 ? parts.join(", ") : startupProgress ? "Loading context" : "";
	}

	function buildWorkingMessage(): string {
		const tokens = displayTokenCount();
		// Claude Code shape: `Crafting… (Reading 2 files · esc to interrupt · ↓ 1.4k tokens)`
		// Duration and tok/s live on the turn summary line (agent-summary); keep the working row clean.
		const statusParts: string[] = [`${interruptShortcutText()} to interrupt`];

		if (tokens > 0) {
			statusParts.push(`↓ ${formatTokens(tokens)} tokens`);
		}
		// Stall hint (inspired by pi-ui's tri-color working indicator; text only, no extra color breaks):
		// no active tools and 30s without token activity likely means stuck; omit while tools run (expected wait).
		const idleMs = Date.now() - Math.max(turnStartTime, lastTokenAt());
		if (activeTools.size === 0 && idleMs >= STALL_AFTER_MS) {
			statusParts.push(`stalled ${formatDuration(idleMs)}`);
		}
		const activity = activitySuffix();
		if (activity) statusParts.unshift(activity);

		// Verb shimmer — continuous float phase, verb-length adaptive.
		const verbText = `${currentVerb}…`;
		const { baseRgb, shimmerRgb } = resolveShimmerColors(CLAUDE_ORANGE);
		const interval = getShimmerIntervalMs(verbText.length);
		const elapsedSinceOrigin = shimmerOriginMs
			? Date.now() - shimmerOriginMs
			: Date.now() - (agentStartTime || turnStartTime || Date.now());
		const baseFrameFloat = Math.max(0, elapsedSinceOrigin) / interval;
		// glyphInfluence continuous (no floor) — avoids phase kicks.
		const glyphWeight = Math.max(0.28, Math.min(0.38, 0.405 - verbText.length * 0.00625));
		const glyphInfluence = sharedGlyphFrame * glyphWeight;
		const frame = baseFrameFloat + glyphInfluence;
		lastFrame = frame;
		const sweptVerb = colorSweep(verbText, frame, baseRgb, shimmerRgb);
		let message = sweptVerb;
		message += statusText(` (${statusParts.join(" · ")})`);
		return message;
	}

	function setResponseTextBlockLength(index: number, length: number): void {
		const previous = responseTextBlockLengths[index] ?? 0;
		responseTextBlockLengths[index] = Math.max(0, length);
		responseLength = Math.max(0, responseLength + responseTextBlockLengths[index] - previous);
	}

	/** Start time of the current user prompt; reused by post-tool turns until the next prompt (for `token-rate`). */
	let rateRunStartTime = 0;

	function updateProviderUsage(message: StreamMessage, final = false): void {
		const output = outputUsage(message);
		if (output > 0) {
			providerOutputTokens = output;
			recordProviderUsage(output, Date.now(), final);
		}
	}

	function resetResponseTracking(message?: StreamMessage): void {
		responseTextBlockLengths = message ? textBlockLengths(message) : [];
		responseLength = message
			? responseTextBlockLengths.reduce((sum, length) => sum + length, 0)
			: 0;
		providerOutputTokens = message ? outputUsage(message) : 0;
	}

	/** `hasUI`/`ui` getters throw after `ctx` is invalidated; swallow and treat as headless during probes. */
	function ctxHasUI(): boolean {
		try {
			return activeCtx?.hasUI === true;
		} catch {
			return false;
		}
	}

	/** Returns `undefined` when `ctx.ui` getter throws after `ctx` invalidation. */
	function ctxUI(): (WorkingUi & { theme?: unknown }) | undefined {
		try {
			return activeCtx?.ui;
		} catch {
			return undefined;
		}
	}

	function syncWorkingMessage(force = false): void {
		syncAttempts++;
		if (!ctxHasUI()) {
			syncNoUi++;
			return;
		}
		applyThemeColors(ctxUI()?.theme);
		const rawMessage = buildWorkingMessage();
		// Width-safe: truncate if wider than terminal.
		const cols =
			Number.isFinite(process.stdout.columns) && (process.stdout.columns ?? 0) > 0
				? (process.stdout.columns ?? 120)
				: 120;
		const nextMessage =
			visibleWidth(rawMessage) > cols ? truncateToWidth(rawMessage, cols, "") : rawMessage;
		if (!force && nextMessage === lastWorkingMessage) {
			syncSame++;
			return;
		}
		lastWorkingMessage = nextMessage;
		lastVisibleMessage = tail(nextMessage);
		try {
			ctxUI()?.setWorkingMessage(nextMessage);
			syncChanged++;
			lastChangeAt = Date.now();
			errorBurstLogged = false;
		} catch (error) {
			syncSetErrors++;
			if (!errorBurstLogged) {
				errorBurstLogged = true;
				logSpinnerError("set_error", error, debugState());
			}
		}
	}

	function restoreDefaultWorkingMessage(): void {
		lastWorkingMessage = null;
		lastVisibleMessage = "";
		lastChangeAt = Date.now();
		if (!ctxHasUI()) {
			syncNoUi++;
			return;
		}
		try {
			ctxUI()?.setWorkingMessage();
		} catch (error) {
			syncSetErrors++;
			if (!errorBurstLogged) {
				errorBurstLogged = true;
				logSpinnerError("restore_error", error, debugState());
			}
		}
	}

	let shimmerUnsub: (() => void) | null = null;
	let refreshFailures = 0;

	/**
	 * A single-frame error does not end the turn's animation. During session switch/reload, `ctx` getters
	 * may throw once before subsequent events swap `activeCtx` to the new ctx; skip and keep ticking,
	 * stopping only after 2s of consecutive failures so one glitch doesn't permanently freeze shimmer.
	 */
	const MAX_REFRESH_FAILURES = 120;

	function scheduleRefreshTick(): void {
		if (!turnActive || shimmerUnsub) return;
		refreshFailures = 0;
		spinnerLog("loop_subscribe", { refreshFailures, ...debugState() });
		shimmerUnsub = subscribeShimmer(() => {
			if (tickerGeneration !== 0 && isStaleTickerGeneration(tickerGeneration)) {
				// Stale instance left after reload: unsubscribe self and stop touching dead ctx.
				stopRefreshLoop("stale-generation");
				return;
			}
			if (!turnActive) return;
			tickCount++;
			lastTickAt = Date.now();
			try {
				syncWorkingMessage();
				if (refreshFailures > 0) {
					spinnerLog("tick_recover", { failures: refreshFailures, ...debugState() });
					errorBurstLogged = false;
				}
				refreshFailures = 0;
			} catch (error) {
				// Exceptions in timers become `uncaughtException` and kill Pi; decorative refreshes must never escape.
				// Only stop on consecutive failures, giving events a recovery window to swap in a new ctx.
				refreshFailures++;
				tickErrors++;
				if (!errorBurstLogged) {
					errorBurstLogged = true;
					logSpinnerError("tick_error", error, {
						...debugState(),
						refreshFailures,
					});
				}
				if (refreshFailures >= MAX_REFRESH_FAILURES) stopRefreshLoop("max-failures");
			}
		});
	}

	/** Immediately restore animation subscription if the turn is still active and it was lost (error/rebuild). */
	function ensureRefreshLoop(): void {
		if (turnActive && !shimmerUnsub) {
			spinnerLog("loop_restart", { reason: "ensure", ...debugState() });
			scheduleRefreshTick();
		}
	}

	function startRefreshLoop(): void {
		stopRefreshLoop("restart");
		syncWorkingMessage(true);
		scheduleRefreshTick();
		loopStarts++;
	}

	function rescheduleRefreshLoop(): void {
		// 16ms shimmer ticker — adaptive is time-based, no reschedule needed.
		if (!turnActive) return;
		if (!shimmerUnsub) scheduleRefreshTick();
		else syncWorkingMessage(true);
	}

	function stopRefreshLoop(reason = "unspecified"): void {
		if (shimmerUnsub) {
			try {
				shimmerUnsub();
			} catch {
				/* ignore */
			}
			shimmerUnsub = null;
			loopStops++;
			spinnerLog("loop_stop", { reason, ...debugState() });
		}
	}

	function clearCompletionTimer(): void {
		if (completionTimer) {
			clearTimeout(completionTimer);
			completionTimer = null;
		}
	}

	function clearThoughtStatusTimer(): void {
		if (thoughtStatusTimer) {
			clearTimeout(thoughtStatusTimer);
			thoughtStatusTimer = null;
		}
	}

	function scheduleThoughtStatusClear(): void {
		clearThoughtStatusTimer();
		if (typeof thinkingStatus !== "number") return;
		const remaining = THOUGHT_DISPLAY_MS - (Date.now() - thoughtForSetAt);
		if (remaining <= 0) {
			thinkingStatus = null;
			if (turnActive) syncWorkingMessage(true);
			else if (!completionTimer) restoreDefaultWorkingMessage();
			return;
		}
		thoughtStatusTimer = setTimeout(() => {
			thoughtStatusTimer = null;
			if (typeof thinkingStatus !== "number") return;
			if (Date.now() - thoughtForSetAt < THOUGHT_DISPLAY_MS) {
				scheduleThoughtStatusClear();
				return;
			}
			thinkingStatus = null;
			if (turnActive) syncWorkingMessage(true);
			else if (!completionTimer) restoreDefaultWorkingMessage();
		}, remaining);
		unrefTimer(thoughtStatusTimer);
	}

	function clearDisplay(): void {
		debugEvent("clear_display");
		stopRefreshLoop("clear-display");
		clearCompletionTimer();
		clearThoughtStatusTimer();
		agentStartTime = 0;
		turnStartTime = 0;
		thinkingStatus = null;
		thoughtForSetAt = 0;
		resetResponseTracking();
		restoreDefaultWorkingMessage();
	}

	function onThinkingEnd(): void {
		if (thinkingStatus !== "thinking") return;
		const duration = Date.now() - thinkingStartTime;
		if (duration < MIN_THINKING_SHOW_MS) {
			thinkingStatus = null;
			clearThoughtStatusTimer();
			return;
		}
		thinkingStatus = duration;
		thoughtForSetAt = Date.now();
		scheduleThoughtStatusClear();
	}

	pi.on("before_agent_start", async () => {
		// Start once per top-level request. Steering/follow-up messages while the
		// agent is active must not reset the timer.
		if (!agentStartTime) agentStartTime = Date.now();
	});

	pi.on("agent_start", async () => {
		if (!agentStartTime) agentStartTime = Date.now();
		debugEvent("agent_start");
	});

	pi.on("session_start", async (_event, ctx) => {
		tickerGeneration = claimTickerGeneration();
		activeCtx = ctx as typeof activeCtx;
		startupProgress = true;
		debugEvent("session_start", { hasUI: ctx.hasUI, tickerGeneration });
		if (ctx.hasUI) {
			try {
				ctx.ui.setWorkingMessage(
					`${CLAUDE_ORANGE}Loading…${RESET}${statusText(" (Reading 1 file, Loading context)")}`,
				);
				lastChangeAt = Date.now();
			} catch (error) {
				logSpinnerError("session_start_set_error", error, debugState());
			}
		}
	});

	pi.on("tool_execution_start", async (event, ctx) => {
		activeCtx = ctx as typeof activeCtx;
		ensureRefreshLoop();
		const id = String((event as any)?.toolCallId ?? `${Date.now()}-${activeTools.size}`);
		const label = toolLabel((event as any)?.toolName);
		activeTools.set(id, label);
		startupProgress = false;
		pauseTokenRate();
		debugEvent("tool_start", { id, label, toolName: (event as any)?.toolName });
		if (turnActive) syncWorkingMessage(true);
	});

	pi.on("tool_execution_end", async (event, ctx) => {
		activeCtx = ctx as typeof activeCtx;
		ensureRefreshLoop();
		const id = String((event as any)?.toolCallId ?? "");
		if (id) activeTools.delete(id);
		resumeTokenRate();
		debugEvent("tool_end", { id, remainingTools: activeTools.size });
		if (turnActive) syncWorkingMessage(true);
	});

	pi.on("turn_start", async (_event, ctx) => {
		activeTurnId++;
		turnActive = true;
		startupProgress = false;
		activeCtx = ctx as typeof activeCtx;
		turnStartedAt = Date.now();
		lastTickAt = turnStartedAt;
		stallLogged = false;
		try {
			applyThemeColors((ctx as { ui?: { theme?: unknown } }).ui?.theme);
		} catch {
			/* stale ctx: skip theme probe */
		}
		turnStartTime = (_event as any)?.timestamp || Date.now();
		if (!agentStartTime) agentStartTime = turnStartTime;
		// Upstream token-rate bridge: reuse rate start within the same user prompt for the footer rate chip.
		if (rateRunStartTime !== agentStartTime) {
			rateRunStartTime = agentStartTime;
			resetTokenRate(turnStartTime);
		}
		startMessageSegment(turnStartTime);
		// Preserve shimmer phase across verb switches — map old progress to the
		// new interval so the band doesn't snap to 0.
		const prevVerb = currentVerb;
		const now = Date.now();
		const newVerb = pickVerb();
		if (prevVerb && shimmerOriginMs) {
			const prevInterval = getShimmerIntervalMs(`${prevVerb}…`.length);
			const newInterval = getShimmerIntervalMs(`${newVerb}…`.length);
			const oldElapsed = now - shimmerOriginMs;
			const oldFrame = oldElapsed / prevInterval;
			// Keep oldFrame continuous with new interval.
			shimmerOriginMs = now - oldFrame * newInterval;
		} else {
			shimmerOriginMs = now;
		}
		// Don't reset sharedGlyphFrame — keep glyph phase continuous.
		currentVerb = newVerb;
		resetResponseTracking();
		clearCompletionTimer();
		if (typeof thinkingStatus !== "number" || Date.now() - thoughtForSetAt >= THOUGHT_DISPLAY_MS) {
			thinkingStatus = null;
			clearThoughtStatusTimer();
		} else {
			scheduleThoughtStatusClear();
		}
		debugEvent("turn_start", { verb: currentVerb, prevVerb });
		startRefreshLoop();
	});

	pi.on("message_update", async (event, ctx) => {
		activeCtx = ctx as typeof activeCtx;
		ensureRefreshLoop();
		// `ui` getter throws after ctx invalidation: never let errors escape events during the invalidation window.
		try {
			applyThemeColors((ctx as { ui?: { theme?: unknown } }).ui?.theme);
		} catch {
			/* stale ctx: skip theme probe */
		}
		const evt = (event as any)?.assistantMessageEvent;
		if (!evt) return;
		lastEvent = `message_update:${String(evt.type ?? "?")}`;
		updateProviderUsage(evt.partial ?? {});
		let statusChanged = false;
		const previousTokenCount = tokenCount();

		if (evt.type === "start") {
			resetResponseTracking(evt.partial);
		} else if (evt.type === "toolcall_start") {
			// Direct tool call from model (thinking/text omitted) still counts as first token.
			markFirstToken();
			updateProviderUsage(evt.partial ?? {});
		} else if (evt.type === "text_start") {
			setResponseTextBlockLength(evt.contentIndex, 0);
			markFirstToken();
		} else if (evt.type === "thinking_start") {
			markFirstToken();
			setResponseTextBlockLength(evt.contentIndex, 0);
			clearThoughtStatusTimer();
			thinkingStatus = "thinking";
			thinkingStartTime = Date.now();
			statusChanged = true;
		} else if (evt.type === "text_delta" || evt.type === "toolcall_delta") {
			// Tool arguments arrive via `toolcall_delta`; omitting them would stall token counts during long file writes.
			if (typeof evt.delta === "string") sampleTokenDelta(evt.delta);
			const previous = responseTextBlockLengths[evt.contentIndex] ?? 0;
			setResponseTextBlockLength(
				evt.contentIndex,
				previous + (typeof evt.delta === "string" ? evt.delta.length : 0),
			);
		} else if (evt.type === "thinking_delta") {
			if (typeof evt.delta === "string") sampleTokenDelta(evt.delta);
			const previous = responseTextBlockLengths[evt.contentIndex] ?? 0;
			setResponseTextBlockLength(
				evt.contentIndex,
				previous + (typeof evt.delta === "string" ? evt.delta.length : 0),
			);
		} else if (evt.type === "text_end") {
			updateProviderUsage(evt.partial ?? {});
			setResponseTextBlockLength(
				evt.contentIndex,
				typeof evt.content === "string" ? evt.content.length : 0,
			);
		} else if (evt.type === "done") {
			// Pi does not currently translate done/error into `message_update`; finalizing happens in `message_end` below.
			// These two branches only fire if the host forwards done/error directly; finalizing the same value is idempotent.
			updateProviderUsage(evt.message, true);
		} else if (evt.type === "error") {
			updateProviderUsage(evt.error);
			resetResponseTracking(evt.error);
		}

		if (evt.type === "thinking_end") {
			onThinkingEnd();
			statusChanged = true;
		}

		if (statusChanged) {
			debugEvent("status_changed", { type: evt.type });
			syncWorkingMessage(true);
			rescheduleRefreshLoop();
			// Same-frame ordering: ensure footer updates even if pi rendered first.
			const timer = setTimeout(() => syncWorkingMessage(true), 0);
			unrefTimer(timer);
			return;
		}

		const nextTokenCount = tokenCount();
		if (previousTokenCount === 0 && nextTokenCount > 0) {
			rescheduleRefreshLoop();
		} else {
			syncWorkingMessage();
		}
	});

	// Cumulative usage from `message_delta` only appears on `message_end`, including unstreamed thinking tokens.
	// `message_end` fires before tool execution and `turn_end`, so it runs before `carryTokenRate`.
	pi.on("message_end", async (event, ctx) => {
		const message = event?.message;
		if (message?.role !== "assistant") return;
		activeCtx = ctx;
		ensureRefreshLoop();
		// On error/abort, usage may still hold `message_start`'s placeholder; only accept increasing values.
		const failed = message.stopReason === "error" || message.stopReason === "aborted";
		updateProviderUsage(message, !failed);
		syncWorkingMessage();
		debugEvent("message_end", {
			stopReason: message.stopReason,
			output: (message as any)?.usage?.output,
			providerOutputTokens,
		});
	});

	pi.on("turn_end", async (_event, ctx) => {
		turnActive = false;
		activeCtx = ctx as typeof activeCtx;
		activeTools.clear();
		startupProgress = false;
		applyThemeColors((ctx as { ui?: { theme?: unknown } }).ui?.theme);
		const turnId = activeTurnId;
		const elapsed = Date.now() - (agentStartTime || turnStartTime);
		debugEvent("turn_end", {
			elapsedMs: elapsed,
			toolResults: Array.isArray((_event as any)?.toolResults)
				? (_event as any).toolResults.length
				: 0,
		});
		stopRefreshLoop("turn_end");
		clearCompletionTimer();

		if (typeof thinkingStatus === "number" && Date.now() - thoughtForSetAt >= THOUGHT_DISPLAY_MS) {
			thinkingStatus = null;
			clearThoughtStatusTimer();
		}

		if (activeCtx?.hasUI) {
			const message = `${STATUS_DIM}✻ Turn took ${formatWorkingDuration(elapsed)}${RESET}`;
			lastWorkingMessage = message;
			lastVisibleMessage = tail(message);
			lastChangeAt = Date.now();
			try {
				activeCtx.ui.setWorkingMessage(message);
			} catch (error) {
				syncSetErrors++;
				logSpinnerError("turn_end_set_error", error, debugState());
			}
			// Completion bell for long tasks (off by default; emit BEL only on TTY to avoid polluting piped output).
			try {
				if (
					config.completionBellAfterSec > 0 &&
					elapsed >= config.completionBellAfterSec * 1000 &&
					process.stdout.isTTY === true
				) {
					process.stdout.write("\x07");
				}
			} catch {
				/* noop */
			}
			completionTimer = setTimeout(() => {
				completionTimer = null;
				if (activeTurnId !== turnId) return;
				debugEvent("completion_restore");
				restoreDefaultWorkingMessage();
			}, TURN_COMPLETION_MS);
			unrefTimer(completionTimer);
		} else if (typeof thinkingStatus !== "number") {
			restoreDefaultWorkingMessage();
		}

		responseLength = 0;
		responseTextBlockLengths = [];
		// Carry this segment's tokens forward so the next turn keeps adding; do not clear rate here (footer shows settled value).
		carryTokenRate();
	});

	pi.on("agent_settled", async () => {
		debugEvent("agent_settled", { completionPending: Boolean(completionTimer) });
		turnActive = false;
		agentStartTime = 0;
		// Preserve the just-finished "Turn took …" line. Settlement means Pi has no
		// automatic continuation left, so clearing here is safe; clearing at
		// agent_end made the completion status vanish during retries/queued work.
		if (completionTimer) return;
		clearDisplay();
	});

	pi.on("session_shutdown", async () => {
		debugEvent("session_shutdown");
		turnActive = false;
		clearCompletionTimer();
		clearThoughtStatusTimer();
		clearDisplay();
		activeCtx = null;
	});
}
