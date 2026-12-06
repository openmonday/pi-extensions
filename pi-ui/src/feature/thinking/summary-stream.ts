import {
	parseProviderThinkingTitleLine,
	splitThinkingChunkBuffer,
	summarizeThinkingChunk,
	THINKING_CHUNK_IDLE_MS,
} from "./summary.ts";

export type ThinkingSummaryStreamOptions = {
	/** When false, `update()` returns `undefined` to fall back completely to legacy preview. */
	liveSummary: boolean;
	/** Provider `**Section title**` takes precedence over local sentence extraction. */
	useProviderTitles: boolean;
	/** Maximum summary history retained within a single run. */
	historyLimit?: number;
};

export type ThinkingSummaryStreamUpdate = {
	active: boolean;
	now: number;
	lastDeltaAt: number;
	/** When the current provider title is already shown in the heading, list only completed sections. */
	providerTitleInHeading?: boolean;
};

const DEFAULT_HISTORY_LIMIT = 200;

/**
 * Maintains the thinking summary stream per run.
 * Pure state machine with injected `now`/`lastDeltaAt`: allows unit testing 2s idle chunk closing
 * and incremental provider title scanning without depending on compact-thinking's animation timer.
 */
export class ThinkingSummaryStream {
	private text = "";
	private buffer = "";
	private summaries: string[] = [];
	private providerTitles: string[] = [];
	private providerCarry = "";
	private providerInFence = false;
	private lastDeltaAt = 0;
	private readonly historyLimit: number;
	private readonly options: ThinkingSummaryStreamOptions;
	private useProviderTitles: boolean;

	constructor(options: ThinkingSummaryStreamOptions) {
		this.options = options;
		this.historyLimit = options.historyLimit ?? DEFAULT_HISTORY_LIMIT;
		this.useProviderTitles = options.useProviderTitles;
	}

	/** Reset when toggling provider title mode in the settings panel to avoid stale scan state. */
	setUseProviderTitles(enabled: boolean) {
		if (this.useProviderTitles === enabled) return;
		this.useProviderTitles = enabled;
		this.reset();
	}

	/** Force-close current buffer on message end; safe even with no new delta. */
	close(now: number): string[] | undefined {
		return this.update(this.text, {
			active: false,
			now,
			lastDeltaAt: 0,
		});
	}

	update(text: string, update: ThinkingSummaryStreamUpdate): string[] | undefined {
		if (!this.options.liveSummary) return undefined;
		if (!this.isAppendOnly(text)) this.reset();

		const delta = text.slice(this.text.length);
		if (delta) this.buffer += delta;
		this.text = text;

		// Incrementally scan new lines for provider titles instead of rescanning from the start every 90ms.
		if (this.useProviderTitles && delta) this.scanProviderTitles(delta);
		if (!update.active && this.providerCarry) {
			this.scanProviderLine(this.providerCarry);
			this.providerCarry = "";
		}

		if (update.active && update.lastDeltaAt > 0) this.lastDeltaAt = update.lastDeltaAt;
		if (this.providerTitles.length > 0) {
			this.buffer = "";
			return update.active && update.providerTitleInHeading
				? this.providerTitles.slice(0, -1)
				: this.providerTitles;
		}

		const forceClose = !update.active;
		const idle =
			update.active &&
			this.lastDeltaAt > 0 &&
			update.now - this.lastDeltaAt >= THINKING_CHUNK_IDLE_MS;
		if (!delta && !forceClose && !idle) return this.summaries;

		const { closed, rest } = splitThinkingChunkBuffer(this.buffer, forceClose || idle);
		this.buffer = rest;
		this.pushSummaries(closed);
		return this.summaries;
	}

	/**
	 * Streaming thinking is append-only. Avoid calling `text.startsWith(previous)` every frame,
	 * which re-compares the entire old text and becomes O(n^2) on long reasoning.
	 * Check 64-char head/tail samples; only do a full comparison when lengths are equal.
	 */
	private isAppendOnly(text: string): boolean {
		if (text.length < this.text.length) return false;
		if (text.length === this.text.length) return text === this.text;
		const sampleLength = Math.min(64, this.text.length);
		if (sampleLength === 0) return true;
		return (
			text.slice(0, sampleLength) === this.text.slice(0, sampleLength) &&
			text.slice(this.text.length - sampleLength, this.text.length) ===
				this.text.slice(-sampleLength)
		);
	}

	private reset() {
		this.text = "";
		this.buffer = "";
		this.summaries = [];
		this.providerTitles = [];
		this.providerCarry = "";
		this.providerInFence = false;
		this.lastDeltaAt = 0;
	}

	private scanProviderTitles(delta: string) {
		const combined = this.providerCarry + delta.replace(/\r\n?/g, "\n");
		const lines = combined.split("\n");
		this.providerCarry = lines.pop() ?? "";
		for (const line of lines) this.scanProviderLine(line);
	}

	private scanProviderLine(line: string) {
		const trimmed = line.trim();
		if (/^```/.test(trimmed)) {
			this.providerInFence = !this.providerInFence;
			return;
		}
		if (this.providerInFence) return;
		const title = parseProviderThinkingTitleLine(trimmed);
		if (!title) return;
		const key = title.toLowerCase();
		if (this.providerTitles.some((existing) => existing.toLowerCase() === key)) return;
		this.providerTitles.push(title);
	}

	private pushSummaries(closed: string[]) {
		for (const chunk of closed) {
			const summary = summarizeThinkingChunk(chunk);
			if (!summary) continue;
			const previous = this.summaries.at(-1);
			if (previous && previous.toLocaleLowerCase() === summary.toLocaleLowerCase()) continue;
			this.summaries.push(summary);
		}
		if (this.summaries.length > this.historyLimit) {
			this.summaries.splice(0, this.summaries.length - this.historyLimit);
		}
	}
}
