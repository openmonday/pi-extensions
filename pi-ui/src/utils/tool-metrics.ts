/**
 * Tool execution elapsed-time / output-size metrics decorator (ported from pi-pretty `src/tools/metrics.ts`, MIT).
 *
 * Usage: wrap a tool's `execute` to record elapsed time in `details` on success
 * (the throw path triggers `onRejected` without swallowing errors). Callers display
 * as needed; the render layer only reads `details`.
 */

/** Elapsed time key on `details` (same name as pi-pretty for cross-package parity). */
export const ELAPSED_MS_KEY = "__prettyElapsedMs";
/** Output character count key on `details` (same name as pi-pretty). */
export const OUTPUT_CHARS_KEY = "__prettyOutputChars";

export function attachExecuteMetrics(
	details: Record<string, unknown> | undefined,
	elapsedMs: number,
	outputChars: number,
): Record<string, unknown> {
	const target = details ?? {};
	target[ELAPSED_MS_KEY] = elapsedMs;
	target[OUTPUT_CHARS_KEY] = outputChars;
	return target;
}

/** Short format for tool execution elapsed time: returns "" (<1s, omitted by caller), otherwise `Ns`/`Nm Ns`. */
export function formatElapsedShort(ms: number): string {
	if (!Number.isFinite(ms) || ms < 1_000) return "";
	const totalSec = Math.floor(ms / 1000);
	const minutes = Math.floor(totalSec / 60);
	const seconds = totalSec % 60;
	if (minutes > 0) return `${minutes}m ${seconds}s`;
	return `${seconds}s`;
}

export function wrapExecuteWithMetrics<TExecute extends (...args: never[]) => Promise<unknown>>(
	execute: TExecute,
	onRejected?: (error: unknown, elapsedMs: number) => void,
): TExecute {
	return (async (...args: never[]) => {
		const start = performance.now();
		try {
			return await execute(...args);
		} catch (error) {
			try {
				onRejected?.(error, performance.now() - start);
			} catch {
				/* Callback must never throw or mask the original error */
			}
			throw error;
		}
	}) as TExecute;
}
