/**
 * Degradation threshold (char count): 78k-char docs take ~160ms async (covered by fallback).
 * Measured with `scripts/benchmark-highlight.ts`; do not guess arbitrary values.
 */
export const MAX_HL_CHARS = 80_000;
/**
 * LRU limit: benchmarks showed 60 docs evicting early (first 10 evicted at cap 48).
 * 128 entries * ~30k avg chars ~= 8MB worst-case memory, acceptable for long sessions.
 * Exported so benchmark scripts can scale load to the cap; production code must not depend on the exact number.
 */
export const MAX_CACHE_ENTRIES = 128;

type CodeToAnsi = (code: string, lang: any, theme: any) => Promise<string>;
/** Injectable Shiki loader (fake loader in tests; dynamic import in production). */
export type ShikiLoader = () => Promise<CodeToAnsi>;
type Loader = ShikiLoader;
type Subscriber = { fallback: readonly string[]; invalidate: () => void };
type Pending = { work: Promise<void>; subscribers: Set<Subscriber> };

let defaultLoad: Promise<CodeToAnsi> | undefined;
const loadDefault: Loader = () => {
	if (!defaultLoad) {
		defaultLoad = import("@shikijs/cli")
			.then((module) => module.codeToANSI as CodeToAnsi)
			.catch((error) => {
				defaultLoad = undefined;
				throw error;
			});
	}
	return defaultLoad;
};

function differs(lines: readonly string[], fallback: readonly string[]): boolean {
	return lines.length !== fallback.length || lines.some((line, index) => line !== fallback[index]);
}

export class ShikiHighlightCache {
	private readonly cache = new Map<string, string[]>();
	private readonly pending = new Map<string, Pending>();
	private readonly loader: Loader;

	constructor(loader: Loader = loadDefault) {
		this.loader = loader;
	}

	get(
		code: string,
		lang: string | undefined,
		theme: string,
		fallback: readonly string[],
		invalidate?: () => void,
	): string[] | undefined {
		if (!lang || code.length > MAX_HL_CHARS) return undefined;
		const key = `${theme}\0${lang}\0${code}`;
		const cached = this.cache.get(key);
		if (cached) {
			this.cache.delete(key);
			this.cache.set(key, cached);
			return cached;
		}

		const existing = this.pending.get(key);
		if (existing) {
			if (invalidate && ![...existing.subscribers].some((item) => item.invalidate === invalidate)) {
				existing.subscribers.add({ fallback, invalidate });
			}
			return undefined;
		}

		const pending: Pending = { work: undefined as never, subscribers: new Set() };
		if (invalidate) pending.subscribers.add({ fallback, invalidate });
		pending.work = this.loader()
			.then((highlight) => highlight(code, lang, theme))
			.then((ansi) => {
				const lines = ansi.replace(/\r/g, "").replace(/\n$/, "").split("\n");
				this.cache.set(key, lines);
				while (this.cache.size > MAX_CACHE_ENTRIES) {
					const oldest = this.cache.keys().next().value;
					if (oldest !== undefined) this.cache.delete(oldest);
				}
				for (const subscriber of pending.subscribers) {
					if (!differs(lines, subscriber.fallback)) continue;
					try {
						subscriber.invalidate();
					} catch {
						// One component must not prevent the other subscribers from repainting.
					}
				}
			})
			.catch(() => {})
			.finally(() => this.pending.delete(key));
		this.pending.set(key, pending);
		return undefined;
	}

	clear(): void {
		this.cache.clear();
	}
}

export const shikiHighlightCache = new ShikiHighlightCache();

/** Prewarm languages * Shiki themes aligned with `resolveShikiTheme` (`github-dark`/`github-light`). */
const PREWARM_LANGS = [
	"typescript",
	"tsx",
	"javascript",
	"markdown",
	"json",
	"python",
	"rust",
	"go",
];
const PREWARM_THEMES = ["github-dark", "github-light"];

let prewarmed = false;

/**
 * Dry-run once at install time: dynamic import + WASM + themes load once (~200ms benchmark),
 * avoiding hitching on the first diff expand. Idempotent; failures are silent (lazy load in `get` remains as fallback).
 */
export function prewarmShikiHighlight(): void {
	if (prewarmed) return;
	prewarmed = true;
	for (const theme of PREWARM_THEMES) {
		for (const lang of PREWARM_LANGS) {
			try {
				shikiHighlightCache.get("", lang, theme, []);
			} catch {
				// Failure falls back to lazy load on subsequent real calls.
			}
		}
	}
}
