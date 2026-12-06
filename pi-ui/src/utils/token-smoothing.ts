/**
 * Smooth discrete token target updates so the working-row token chip ticks up frame by frame.
 *
 * A provider's SSE delta is often 40-110 chars (~10-30 tokens); writing the target directly
 * to the working row makes the chip jump in chunks. Caching a displayed value and easing
 * exponentially toward rising targets (at least +1 per frame), while holding monotonic
 * mid-turn against minor downward revisions until reset (target = 0 on new turn), keeps
 * pace with the real rate while letting the count climb smoothly.
 */

/** Easing time constant; larger is slower; 250ms yields ~1-2 tokens per frame at 60fps. */
export const DEFAULT_SMOOTHING_TAU_MS = 250;

export type TokenSmoother = {
	/** Given the target at `now`, return the integer token count to display at that time. */
	next(target: number, now?: number): number;
};

export function createTokenSmoother(tauMs = DEFAULT_SMOOTHING_TAU_MS): TokenSmoother {
	let displayed = 0;
	let at = 0;
	const tau = Math.max(1, tauMs);
	return {
		next(target: number, now = Date.now()): number {
			if (!Number.isFinite(target) || target <= 0) {
				displayed = 0;
				at = now;
				return 0;
			}
			// First sample: start from the actual value instead of creeping up from 0.
			if (displayed <= 0) {
				displayed = target;
				at = now;
				return Math.ceil(target);
			}
			// Providers occasionally emit slightly smaller revisions mid-message (e.g. text_end
			// full text shorter than streamed deltas). Stay monotonic mid-turn instead of
			// stepping backward; real turn resets come from target = 0.
			if (target < displayed) {
				at = now;
				return Math.max(1, Math.floor(displayed));
			}
			const dt = Math.max(0, now - at);
			at = now;
			const gap = target - displayed;
			if (gap <= 0) return Math.floor(displayed);
			const step = Math.max(1, gap * (1 - Math.exp(-dt / tau)));
			displayed = Math.min(target, displayed + step);
			return Math.max(1, Math.floor(displayed));
		},
	};
}
