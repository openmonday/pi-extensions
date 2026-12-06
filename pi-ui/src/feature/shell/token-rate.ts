/**
 * Shared state for footer output rate: working-message collects, footer displays.
 *
 * `average`: wall-clock average for a user prompt (tool wait included in denominator), shown as `avg`.
 * `live`: instantaneous rate over the last 1 second; clock pauses during tool execution, shown as `live`;
 * settles to the overall average once the prompt completes.
 * Tokens share the same source as working-message: increasing provider `usage.output` overrides estimates,
 * otherwise accumulated from deltas (CJK = 1 token, others = chars/4). Non-increasing usage is ignored
 * because Anthropic's `message_start` emits a small `output_tokens` and repeats it on every partial until
 * the final `message_delta`. On `message_end`, the segment total is finalized using its `usage`.
 * Pi's turn is a single assistant message; tool completion starts a new turn. Tokens carry across turns;
 * timing and TTFT reset only on the next user prompt.
 * TTFT: ms from user prompt start to the first content block (text/thinking/toolcall); recorded once per
 * prompt and preserved until overwritten by the next prompt.
 */

export type TokenRateMode = "average" | "live";

const LIVE_WINDOW_MS = 1_000;
const MIN_SPAN_MS = 250;
const CJK_CHARS =
	/[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g;

interface TokenSample {
	t: number;
	cum: number;
}

let runStartTime = 0;
let carriedTokens = 0;
let currentTokens = 0;
let pauseStartedAt = 0;
/** Concurrent tool call count; live sampling pauses when > 0. */
let activeTools = 0;
let lastRate = 0;
let lastLiveRate = 0;
let firstTokenAt = 0;
let lastActivityAt = 0;
let samples: TokenSample[] = [];
let usageAnchorTime = 0;
let usageAnchorTokens = 0;
let countedUsage = 0;

/** New user prompt: reset timing, accumulated tokens, settled rate, and TTFT. */
export function resetTokenRate(startAt = 0): void {
	runStartTime = startAt;
	carriedTokens = 0;
	currentTokens = 0;
	pauseStartedAt = 0;
	activeTools = 0;
	lastRate = 0;
	lastLiveRate = 0;
	firstTokenAt = 0;
	lastActivityAt = startAt;
	samples = [];
	usageAnchorTime = 0;
	usageAnchorTokens = 0;
	countedUsage = 0;
}

/**
 * One assistant reply ended: keep timing and TTFT, and carry the segment's tokens into `carriedTokens`.
 * The next segment starts counting from 0 and adds `carriedTokens` during sampling.
 */
export function carryTokenRate(): void {
	if (currentTokens > 0) carriedTokens += currentTokens;
	currentTokens = 0;
	countedUsage = 0;
}

/** Tool execution started: increment count; only the first active tool pauses live sampling. */
export function pauseTokenRate(now = Date.now()): void {
	if (!runStartTime) return;
	activeTools += 1;
	if (activeTools === 1 && !pauseStartedAt) pauseStartedAt = now;
}

/** Tool execution ended: decrement count; only the last active tool resumes sampling. */
export function resumeTokenRate(): void {
	activeTools = Math.max(0, activeTools - 1);
	if (activeTools === 0 && pauseStartedAt) {
		pauseStartedAt = 0;
	}
}

/** Called when the first content block of the prompt begins; subsequent messages in the same prompt do not overwrite it. */
export function markFirstToken(now = Date.now()): void {
	if (runStartTime && !firstTokenAt) firstTokenAt = now;
	if (runStartTime && now > lastActivityAt) lastActivityAt = now;
}

/** Most recent token activity timestamp (max of sample/usage/first-token); returns run start if none. */
export function lastTokenAt(): number {
	return lastActivityAt;
}

function estimateTokens(text: string): number {
	if (!text) return 0;
	const cjk = text.match(CJK_CHARS)?.length ?? 0;
	return Math.ceil(cjk + (text.length - cjk) / 4);
}

function pushSample(time: number, cum: number): void {
	samples.push({ t: time, cum });
	const cutoff = time - LIVE_WINDOW_MS;
	while (samples.length > 1 && samples[0]!.t < cutoff) samples.shift();
}

function updateRates(now: number): void {
	const total = carriedTokens + currentTokens;
	const elapsed = (now - runStartTime) / 1000;
	if (elapsed > 0) lastRate = total / elapsed;
	if (samples.length < 2) return;
	const first = samples[0]!;
	const last = samples[samples.length - 1]!;
	const span = last.t - first.t;
	if (span >= MIN_SPAN_MS) {
		lastLiveRate = ((last.cum - first.cum) * 1000) / span;
	}
}

/** Sample once per text delta. Deltas during tool pause still accumulate tokens without entering the window. */
export function sampleTokenDelta(delta: string, now = Date.now()): void {
	if (!runStartTime) return;
	if (now > lastActivityAt) lastActivityAt = now;
	const added = estimateTokens(delta);
	if (added <= 0) return;
	currentTokens += added;
	if (pauseStartedAt) return;
	pushSample(now, carriedTokens + currentTokens);
	updateRates(now);
}

/**
 * Record provider `usage.output` for the current segment. Increasing usage is spread back into the window
 * via anchors: the first report spans from message start to now, and each subsequent report spreads the delta
 * after the previous report. Non-increasing reports are ignored so `message_start` placeholders don't overwrite
 * delta estimates. `final` is used at `message_end`: treats `output` as the segment total, correcting over/under
 * estimates. Final totals include unstreamed thinking tokens that do not belong to the last second, so the
 * window is only shifted uniformly rather than backfilled.
 */
export function recordProviderUsage(output: number, now = Date.now(), final = false): void {
	if (!runStartTime || output <= 0) return;
	if (now > lastActivityAt) lastActivityAt = now;
	if (final) {
		const shift = output - currentTokens;
		for (const sample of samples) sample.cum += shift;
		countedUsage = output;
		currentTokens = output;
		usageAnchorTime = now;
		usageAnchorTokens = output;
		updateRates(now);
		return;
	}
	if (output <= countedUsage) return;
	const firstReport = countedUsage === 0;
	const jump = output - countedUsage;
	countedUsage = output;
	// Increasing provider count is authoritative and overrides this segment's estimate.
	currentTokens = output;
	if (firstReport) {
		samples = samples.filter((sample) => sample.t < usageAnchorTime);
		pushSample(usageAnchorTime, carriedTokens + usageAnchorTokens);
	}
	const span = Math.max(now - usageAnchorTime, 1);
	const count = Math.min(Math.max(Math.ceil(jump / 16), 1), 32);
	const base = firstReport
		? carriedTokens + usageAnchorTokens
		: carriedTokens + currentTokens - jump;
	for (let i = 1; i <= count; i++) {
		pushSample(usageAnchorTime + (span * i) / count, base + (jump * i) / count);
	}
	usageAnchorTime = now;
	usageAnchorTokens = currentTokens;
	updateRates(now);
}

/** Current message segment started: reset provider anchors. */
export function startMessageSegment(now = Date.now()): void {
	if (!runStartTime) return;
	usageAnchorTime = now;
	usageAnchorTokens = currentTokens;
	countedUsage = 0;
}

/** Total accumulated tokens for the prompt: carried segments + current segment. */
export function totalTokens(): number {
	return carriedTokens + currentTokens;
}

/** Current `average` value: live average during prompt, settled value outside prompt. */
export function currentTokenRate(): number {
	return lastRate;
}

/**
 * Returns the rate for the given display mode. `live` uses the window rate during generation and falls back
 * to the overall average when window data is insufficient or after the prompt ends.
 * While paused for tools, the clock stays still and the last window value is shown.
 */
export function displayTokenRate(mode: TokenRateMode): number {
	if (mode === "live" && samples.length >= 2 && lastLiveRate > 0) {
		return lastLiveRate;
	}
	return lastRate;
}

/** Current prompt TTFT (ms); returns 0 if no first token or no active prompt. Preserved after settling. */
export function currentTtftMs(): number {
	if (!runStartTime || !firstTokenAt) return 0;
	return Math.max(0, firstTokenAt - runStartTime);
}

/** Milliseconds under 1 second, otherwise seconds with 1 decimal place. */
export function formatTtft(ttftMs: number): string {
	if (ttftMs < 1000) return `${Math.round(ttftMs)}ms`;
	return `${(ttftMs / 1000).toFixed(1)}s`;
}

/** `avg 1.2k tok/s (TTFT: 812ms)`; returns empty string if no data, omits parenthetical if no first token or `showTtft` is false. */
export function formatTokenRate(
	rate: number,
	ttftMs = 0,
	mode: TokenRateMode = "average",
	showTtft = true,
): string {
	if (!Number.isFinite(rate) || rate <= 0) return "";
	const value = rate >= 1000 ? `${(rate / 1000).toFixed(1)}k` : `${Math.round(rate)}`;
	const ttft =
		showTtft && Number.isFinite(ttftMs) && ttftMs > 0 ? ` (TTFT: ${formatTtft(ttftMs)})` : "";
	const label = mode === "live" ? "live" : "avg";
	return `${label} ${value} tok/s${ttft}`;
}
