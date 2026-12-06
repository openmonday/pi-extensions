/**
 * Shared tickers — 90ms for glyph/thinking, 16ms for 60fps shimmer.
 * 90ms drives the spinner glyph (180ms via 2 ticks); 16ms drives the verb
 * shimmer sweep. Both timers are unref'd and auto-stop with no subscribers.
 *
 * Ported from cc-my-pi's ticker.ts (MIT, Tim van den Hoorn / FammasMaz).
 */

let timer: ReturnType<typeof setInterval> | null = null;
const subs = new Set<() => void>();

let shimmerTimer: ReturnType<typeof setInterval> | null = null;
const shimmerSubs = new Set<() => void>();

function ensure(): void {
	if (timer) return;
	timer = setInterval(() => {
		for (const fn of [...subs]) {
			try {
				fn();
			} catch {
				/* ignore */
			}
		}
	}, 90);
	(timer as any)?.unref?.();
}

function maybeStop(): void {
	if (subs.size === 0 && timer) {
		clearInterval(timer);
		timer = null;
	}
}

function ensureShimmer(): void {
	if (shimmerTimer) return;
	shimmerTimer = setInterval(() => {
		for (const fn of [...shimmerSubs]) {
			try {
				fn();
			} catch {
				/* ignore */
			}
		}
	}, 16);
	(shimmerTimer as any)?.unref?.();
}

function maybeStopShimmer(): void {
	if (shimmerSubs.size === 0 && shimmerTimer) {
		clearInterval(shimmerTimer);
		shimmerTimer = null;
	}
}

export function subscribeTicker(fn: () => void): () => void {
	subs.add(fn);
	ensure();
	return () => {
		subs.delete(fn);
		maybeStop();
	};
}

export function subscribeShimmer(fn: () => void): () => void {
	shimmerSubs.add(fn);
	ensureShimmer();
	return () => {
		shimmerSubs.delete(fn);
		maybeStopShimmer();
	};
}

/**
 * Generation guard across `/reload`.
 *
 * Note: claim the generation only on `session_start`, never when the extension factory executes.
 * During project-trust preflight, Pi runs the extension factory before running the final instance;
 * claiming during factory setup would mark the earlier instance stale immediately, causing shimmer
 * to unsubscribe every frame and only re-subscribe on events (appearing frozen).
 */
const TICKER_GENERATION_KEY = Symbol.for("pi-claude-code.ticker-generation");

export function claimTickerGeneration(): number {
	const host = globalThis as Record<symbol, unknown>;
	const next =
		(typeof host[TICKER_GENERATION_KEY] === "number"
			? (host[TICKER_GENERATION_KEY] as number)
			: 0) + 1;
	host[TICKER_GENERATION_KEY] = next;
	return next;
}

export function isStaleTickerGeneration(captured: number): boolean {
	const host = globalThis as Record<symbol, unknown>;
	return host[TICKER_GENERATION_KEY] !== captured;
}

/** Test helper — force stop. */
export function _resetTicker(): void {
	if (timer) {
		clearInterval(timer);
		timer = null;
	}
	if (shimmerTimer) {
		clearInterval(shimmerTimer);
		shimmerTimer = null;
	}
	subs.clear();
	shimmerSubs.clear();
	(globalThis as Record<symbol, unknown>)[TICKER_GENERATION_KEY] = 0;
}
