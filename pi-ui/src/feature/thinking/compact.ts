// Local inline implementation of compact-thinking, forked from pi-compact-thinking (MIT,
// https://github.com/tifandotme/pi-extensions/tree/master/packages/pi-compact-thinking).
// Differences:
// 1. No longer depends on the upstream package — configuration is decoupled and managed by
//    claude-code-style via installCompactThinking / updateConfig (module-level config object;
//    compact-thinking.json file I/O removed).
// 2. Merged upstream fork patch: keeps the thinking animation alive while subagent tools
//    (Agent/Agents) execute, finalizing only on tool_execution_end or the next text/thinking boundary.
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
	AssistantMessageComponent,
	ExtensionAPI,
	Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Box,
	type Component,
	Markdown,
	Spacer,
	Text,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { getAssistantMessagePrototype } from "../../compat/pi-internals.ts";
import {
	animateCompactThinkingText,
	formatThoughtDuration,
	styleCompactThinkingText,
} from "../../renderer/compact/mode.ts";
import { isToolTuiFullscreen } from "../../renderer/tool/names.ts";
import { TOOL_CARD_BG_SLOT } from "../../renderer/tool/tool-state.ts";
import { refreshMountedTranscript } from "../../renderer/transcript/refresh.ts";
import { isTranscriptComponent } from "../../renderer/transcript/scope.ts";
import { keyText } from "../../utils/keybindings.ts";
import {
	COMPACT_THINKING_OWNER,
	COMPACT_THINKING_PATCH_KEY,
	PATCH_NAME_KEY,
	PROTOTYPE_ORIGINAL_KEY,
	patchRegistry,
} from "../../utils/patch-keys.ts";
import {
	hasCjkText,
	hasThinkingLinkReferenceDefinition,
	hasThinkingMarkdownStructure,
	latestThinkingLines,
	parseThinkingDocument,
	type ThinkingDocument,
	ThinkingDocumentBuilder,
	type ThinkingSection,
	thinkingDocumentCurrentTitle,
	thinkingSectionBody,
	wrapPlainThinkingText,
} from "./document.ts";
import { THINKING_REDACTED_RE } from "./summary.ts";

// Compatibility re-exports for legacy internal import paths; pure summary helpers now live in summary.ts.
export {
	extractProviderThinkingTitles,
	extractThinkingSummaryCandidates,
	splitThinkingChunkBuffer,
	summarizeThinkingChunk,
} from "./summary.ts";

// TUI re-export resolution fails in pi-tui type declarations; use a minimal structural type locally (only requestRender is needed).
type RenderTui = { requestRender(force?: boolean): void };

// `AssistantMessageComponent` can only be used as a value in pi-coding-agent type declarations.
type AssistantMessageComponentLike = InstanceType<typeof AssistantMessageComponent>;

export type CompactThinkingConfig = {
	useSummaryTitlesAsThinkingTitle: boolean;
	previewLines: number;
	/** Collapsed preview lines after thinking completes; `null` = follow `previewLines` (preserve legacy behavior). */
	completedPreviewLines: number | null;
	animationIntervalMs: number;
	/** Max lines when expanded (tail window for legacy raw preview; ignored in document mode). */
	thinkingExpandedMaxLines: number;
	/** Master animation gate (`prefers-reduced-motion` equivalent): when true, skips starting the thinking frame loop. */
	reduceAnimations?: boolean;
	/** `true` = document mode (2-line collapse + full expand); `false` = legacy raw preview. */
	thinkingLiveSummary?: boolean;
	/** Body lines retained when collapsed in document mode. */
	thinkingSummaryLimit?: number;
	/** Max trailing lines retained when expanded in document mode; 0/omitted = always show full text. */
	thinkingDocumentMaxLines?: number;
	/** Legacy summary mode: show raw thinking when expanded. */
	showRawThinking?: boolean;
};

export type CompactThinkingController = {
	updateConfig(next: CompactThinkingConfig): void;
	/**
	 * Read-only query: total visible thinking duration (ms) for an assistant message.
	 * Used by the compact renderer to generate `Thought for 8s` without creating a second timer.
	 * Returns `undefined` when no record or active thinking exists.
	 */
	getMessageThinkingDurationMs?(messageTimestamp: number): number | undefined;
	/** Whether the given message is still in compact-thinking's active thinking state. */
	isMessageThinkingActive?(messageTimestamp: number): boolean;
	/** Reuse compact-thinking's configured animation frame without starting an independent timer. */
	getThinkingAnimationFrame?(): number;
	/** Reuse compact-thinking's animation loop while the compact summary remains in loading state. */
	setCompactSummaryActive?(active: boolean): void;
};

type DurationEntryData = {
	messageTimestamp: number;
	contentIndex: number;
	durationMs: number;
};

type SummaryPart = {
	title: string;
	body: string;
};

type ActiveThinking = {
	messageTimestamp: number;
	contentIndex: number;
	startedAt: number;
};

// `MarkdownTransformer` re-export resolution fails in pi-coding-agent type declarations; use a minimal structural type locally.
type MarkdownTransformer = (
	markdown: string,
	context: {
		messageType: "user" | "assistant" | "assistant-thinking";
		isStreaming: boolean;
		availableWidth: number;
	},
) => string;

type AssistantInternals = {
	contentContainer: {
		clear(): void;
		addChild(component: Component): void;
	};
	hideThinkingBlock: boolean;
	markdownTheme: ConstructorParameters<typeof Markdown>[3];
	hiddenThinkingLabel: string;
	outputPad: number;
	isStreaming: boolean;
	markdownTransformers: readonly MarkdownTransformer[];
	lastMessage?: AssistantMessage;
	hasToolCalls: boolean;
	updateContent(message: AssistantMessage): void;
};

type PatchedPrototype = typeof AssistantMessageComponent.prototype & {
	updateContent: (message: AssistantMessage, isStreaming?: boolean) => void;
};

// Configuration is managed by claude-code-style (`installCompactThinking` injects initial values,
// `updateConfig` updates at runtime); upstream config file I/O was removed.
const COMPACT_THINKING_DEFAULTS: Required<CompactThinkingConfig> = {
	useSummaryTitlesAsThinkingTitle: true,
	previewLines: 3,
	completedPreviewLines: null,
	animationIntervalMs: 90,
	thinkingExpandedMaxLines: 200,
	// Tests and direct library callers keep the old raw renderer unless they opt in.
	// The host config always passes the real default (true).
	thinkingLiveSummary: false,
	thinkingSummaryLimit: 0,
	thinkingDocumentMaxLines: 0,
	showRawThinking: false,
	reduceAnimations: false,
};

const config: CompactThinkingConfig = { ...COMPACT_THINKING_DEFAULTS };

const DURATION_ENTRY_TYPE = "compact-thinking-duration";

/** Read-only query delegates for the currently active session (used by the compact rendering layer). */
type ThinkingDurationQuery = (messageTimestamp: number) => number | undefined;
type ThinkingActiveQuery = (messageTimestamp: number) => boolean;
let activeThinkingQuery: ThinkingDurationQuery | undefined;
let activeThinkingStateQuery: ThinkingActiveQuery | undefined;
let activeThinkingAnimationFrameQuery: (() => number) | undefined;
let activeCompactSummarySetter: ((active: boolean) => void) | undefined;

function restoreDurationEntries(
	entries: Array<{ type: string; customType?: string; data?: unknown }>,
	completedDurations: Map<number, Map<number, number>>,
) {
	completedDurations.clear();
	for (const entry of entries) {
		if (
			entry.type !== "custom" ||
			entry.customType !== DURATION_ENTRY_TYPE ||
			!entry.data ||
			typeof entry.data !== "object"
		) {
			continue;
		}

		const data = entry.data as Partial<DurationEntryData>;
		if (
			typeof data.messageTimestamp !== "number" ||
			!Number.isFinite(data.messageTimestamp) ||
			typeof data.contentIndex !== "number" ||
			!Number.isInteger(data.contentIndex) ||
			typeof data.durationMs !== "number" ||
			!Number.isFinite(data.durationMs) ||
			data.durationMs < 1
		) {
			continue;
		}

		let durations = completedDurations.get(data.messageTimestamp);
		if (!durations) {
			durations = new Map();
			completedDurations.set(data.messageTimestamp, durations);
		}
		durations.set(data.contentIndex, data.durationMs);
	}
}

function getThinkingToggleHint() {
	const keys = keyText("app.thinking.toggle");
	return keys.length > 0 ? `${keys} to expand` : undefined;
}

function thinkingExpandAction(): string | undefined {
	return isToolTuiFullscreen() ? "click to show more" : getThinkingToggleHint();
}

// Only wrap the head window; cache uncolored wrapped lines and apply coloring on retrieval to avoid stale ANSI across theme switches.
type PreviewCacheEntry = { lines: string[]; hiddenOutside: number };
const previewCache = new Map<string, PreviewCacheEntry>();
export const THINKING_PREVIEW_CACHE_MAX = 2_048;
const PREVIEW_BUDGET_MIN_CHARS = 2_000;
const PREVIEW_BUDGET_SLACK_LINES = 2;

function getCachedPreview(key: string): PreviewCacheEntry | undefined {
	const entry = previewCache.get(key);
	if (!entry) return undefined;
	previewCache.delete(key);
	previewCache.set(key, entry);
	return entry;
}

function cachePreview(key: string, entry: PreviewCacheEntry): void {
	previewCache.delete(key);
	while (previewCache.size >= THINKING_PREVIEW_CACHE_MAX) {
		const oldest = previewCache.keys().next().value;
		if (oldest === undefined) break;
		previewCache.delete(oldest);
	}
	previewCache.set(key, entry);
}

type SectionMarkdownEntry = {
	body: string;
	width: number;
	streaming: boolean;
	theme: unknown;
	markdownTheme: unknown;
	lines: string[];
};
const sectionMarkdownCache = new Map<string, SectionMarkdownEntry>();
export const THINKING_SECTION_MARKDOWN_CACHE_MAX = 128;

/**
 * Section-level cache for expanded documents, keyed by section object identity.
 *
 * The incremental builder only replaces the growing last section and reuses earlier section
 * objects; during streaming expansion only the last section re-renders instead of rebuilding
 * headings/bodies for the entire document every frame. `WeakMap` lets old sections be GC'd with the doc.
 */
type SectionBlockEntry = {
	width: number;
	padding: number;
	theme: unknown;
	markdownTheme: unknown;
	markdownTransform: unknown;
	lines: string[];
};
let sectionBlockCache = new WeakMap<ThinkingSection, SectionBlockEntry>();

/**
 * Stable-prefix cache for expanded documents (shared per run).
 *
 * `ThinkingPreviewBlock` is reconstructed on every `updateContent`, so instance fields don't outlive
 * a single frame; however, the incremental builder reuses earlier section object identities. Storing
 * rendered lines + each section's start line index by `messageTimestamp:runStartIndex` allows the next
 * frame to truncate and re-render only the last growing section. Rebuilt in full on width/theme/padding change.
 */
type DocumentBodyCacheEntry = {
	width: number;
	padding: number;
	theme: unknown;
	markdownTheme: unknown;
	markdownTransform: unknown;
	global: boolean;
	raw: string;
	sections: ThinkingSection[];
	starts: number[];
	blockChars: number[];
	lines: string[];
	chars: number;
};
const documentBodyCaches = new Map<string, DocumentBodyCacheEntry>();
export const THINKING_DOCUMENT_BODY_CACHE_MAX = 4;
const DOCUMENT_BODY_CACHE_CHARS = 8 * 1024 * 1024;

export function thinkingDocumentBodyCacheSize(): number {
	return documentBodyCaches.size;
}

function documentBodyCacheKey(messageTimestamp: number, runStartIndex: number): string {
	return thinkingKey(messageTimestamp, runStartIndex);
}

function touchDocumentBodyCache(key: string, entry: DocumentBodyCacheEntry): void {
	documentBodyCaches.delete(key);
	documentBodyCaches.set(key, entry);
	let total = 0;
	for (const cached of documentBodyCaches.values()) total += cached.chars;
	while (
		documentBodyCaches.size > 1 &&
		(documentBodyCaches.size > THINKING_DOCUMENT_BODY_CACHE_MAX ||
			total > DOCUMENT_BODY_CACHE_CHARS)
	) {
		const oldest = documentBodyCaches.keys().next().value;
		if (oldest === undefined || oldest === key) break;
		const evicted = documentBodyCaches.get(oldest);
		if (evicted) total -= evicted.chars;
		documentBodyCaches.delete(oldest);
	}
}

export function thinkingSectionMarkdownCacheSize(): number {
	return sectionMarkdownCache.size;
}

function renderSectionMarkdownCached(
	body: string,
	width: number,
	streaming: boolean,
	theme: unknown,
	markdownTheme: unknown,
	render: () => string[],
): string[] {
	const key = `${width}:${streaming ? 1 : 0}:${body}`;
	const hit = sectionMarkdownCache.get(key);
	if (
		hit &&
		hit.body === body &&
		hit.width === width &&
		hit.streaming === streaming &&
		hit.theme === theme &&
		hit.markdownTheme === markdownTheme
	) {
		sectionMarkdownCache.delete(key);
		sectionMarkdownCache.set(key, hit);
		return hit.lines;
	}
	const lines = render();
	sectionMarkdownCache.delete(key);
	while (sectionMarkdownCache.size >= THINKING_SECTION_MARKDOWN_CACHE_MAX) {
		const oldest = sectionMarkdownCache.keys().next().value;
		if (oldest === undefined) break;
		sectionMarkdownCache.delete(oldest);
	}
	sectionMarkdownCache.set(key, { body, width, streaming, theme, markdownTheme, lines });
	return lines;
}

export function clearThinkingPreviewCache(): void {
	previewCache.clear();
	expandedWrapCache.clear();
	expandedMarkdownCache.clear();
	sectionMarkdownCache.clear();
	sectionBlockCache = new WeakMap();
	documentBodyCaches.clear();
	expandedMarkdownCacheChars = 0;
}

type ExpandedWrapEntry = { text: string; lines: string[] };
const expandedWrapCache = new Map<string, ExpandedWrapEntry>();
export const THINKING_EXPANDED_WRAP_CACHE_MAX = 64;

function expandedWrapKey(messageTimestamp: number, runStartIndex: number, width: number): string {
	return `${messageTimestamp}:${runStartIndex}:${width}`;
}

function wrapExpandedThinking(
	messageTimestamp: number,
	runStartIndex: number,
	text: string,
	width: number,
): string[] {
	const key = expandedWrapKey(messageTimestamp, runStartIndex, width);
	const hit = expandedWrapCache.get(key);
	if (hit && hit.text === text) {
		expandedWrapCache.delete(key);
		expandedWrapCache.set(key, hit);
		return hit.lines;
	}
	const lines = wrapTextWithAnsi(text.replace(/\t/g, "   "), Math.max(1, width));
	expandedWrapCache.delete(key);
	while (expandedWrapCache.size >= THINKING_EXPANDED_WRAP_CACHE_MAX) {
		const oldest = expandedWrapCache.keys().next().value;
		if (oldest === undefined) break;
		expandedWrapCache.delete(oldest);
	}
	expandedWrapCache.set(key, { text, lines });
	return lines;
}

function evictExpandedWraps(messageTimestamp: number, runStartIndex: number): void {
	for (const key of expandedWrapCache.keys()) {
		const [ts, run] = key.split(":");
		if (Number(ts) === messageTimestamp && Number(run) === runStartIndex) {
			expandedWrapCache.delete(key);
		}
	}
	for (const key of expandedMarkdownCache.keys()) {
		const [ts, run] = key.split(":");
		if (Number(ts) === messageTimestamp && Number(run) === runStartIndex) {
			const entry = expandedMarkdownCache.get(key);
			if (entry) expandedMarkdownCacheChars -= entry.chars;
			expandedMarkdownCache.delete(key);
		}
	}
}

export function thinkingPreviewCacheSize(): number {
	return previewCache.size;
}

export function thinkingExpandedWrapCacheSize(): number {
	return expandedWrapCache.size;
}

/**
 * Expanded Markdown render cache (populated only when finalized; streaming stays plain text).
 * Shares keys with `expandedWrapCache` in a separate table. Markdown output embeds theme ANSI codes,
 * so entries bind to the theme object and invalidate/re-render on theme switch.
 */
type ExpandedMarkdownEntry = { text: string; theme: unknown; lines: string[]; chars: number };
const expandedMarkdownCache = new Map<string, ExpandedMarkdownEntry>();
export const THINKING_EXPANDED_MARKDOWN_CACHE_MAX = 32;
/** Whole-document render cache for legacy raw preview is also bounded by character budget to prevent large docs from lingering. */
const EXPANDED_MARKDOWN_CACHE_CHARS = 4 * 1024 * 1024;
let expandedMarkdownCacheChars = 0;

function lineChars(lines: readonly string[]): number {
	let chars = 0;
	for (const line of lines) chars += line.length;
	return chars;
}

function evictExpandedMarkdownCache(protectedKey: string): void {
	while (
		expandedMarkdownCache.size > 1 &&
		(expandedMarkdownCache.size > THINKING_EXPANDED_MARKDOWN_CACHE_MAX ||
			expandedMarkdownCacheChars > EXPANDED_MARKDOWN_CACHE_CHARS)
	) {
		const oldest = expandedMarkdownCache.keys().next().value;
		if (oldest === undefined || oldest === protectedKey) break;
		const entry = expandedMarkdownCache.get(oldest);
		if (entry) expandedMarkdownCacheChars -= entry.chars;
		expandedMarkdownCache.delete(oldest);
	}
}

function renderExpandedMarkdown(
	messageTimestamp: number,
	runStartIndex: number,
	text: string,
	width: number,
	render: () => string[],
	theme: unknown,
): string[] {
	const key = expandedWrapKey(messageTimestamp, runStartIndex, width);
	const hit = expandedMarkdownCache.get(key);
	if (hit && hit.text === text && hit.theme === theme) {
		expandedMarkdownCache.delete(key);
		expandedMarkdownCache.set(key, hit);
		return hit.lines;
	}
	const lines = render();
	if (hit) expandedMarkdownCacheChars -= hit.chars;
	expandedMarkdownCache.delete(key);
	expandedMarkdownCache.set(key, { text, theme, lines, chars: lineChars(lines) });
	expandedMarkdownCacheChars += lineChars(lines);
	evictExpandedMarkdownCache(key);
	return lines;
}

export function thinkingExpandedMarkdownCacheSize(): number {
	return expandedMarkdownCache.size;
}

/** For tests/diagnostics only: approximate character count currently held in the legacy expanded cache. */
export function thinkingExpandedMarkdownCacheChars(): number {
	return expandedMarkdownCacheChars;
}

/** Estimate wrapped line count by visible width without full `Text` wrapping. Counts hidden lines in unwrapped long paragraphs too. */
function countWrappedLines(text: string, contentWidth: number): number {
	if (!text) return 0;
	const width = Math.max(1, contentWidth);
	let lines = 0;
	for (const raw of text.replace(/\t/g, "   ").split(/\r\n|\r|\n/)) {
		const w = visibleWidth(raw);
		lines += w === 0 ? 1 : Math.ceil(w / width);
	}
	return lines;
}

function padPreviewLine(line: string, width: number, padding: number): string {
	const left = padding > 0 ? " ".repeat(padding) : "";
	const right = padding > 0 ? " ".repeat(padding) : "";
	const withMargins = left + line + right;
	return withMargins + " ".repeat(Math.max(0, width - visibleWidth(withMargins)));
}

function layoutThinkingPreview(
	text: string,
	width: number,
	padding: number,
	/** `true` = take tail window (follow latest during streaming, visually scrolling with content); `false` = take head window (stop at start once complete). */
	followTail: boolean,
	previewLines: number,
): { visible: string[]; hiddenLines: number } {
	if (!text || previewLines <= 0) return { visible: [], hiddenLines: 0 };
	// Drop blank lines in collapsed preview so paragraph gaps don't eat into the window; full view keeps them intact.
	const dense = text
		.split(/\r\n|\r|\n/)
		.filter((line) => line.trim() !== "")
		.join("\n");
	if (!dense) return { visible: [], hiddenLines: 0 };
	const contentWidth = Math.max(1, width - padding * 2);
	const budget = Math.max(
		width * (previewLines + PREVIEW_BUDGET_SLACK_LINES),
		PREVIEW_BUDGET_MIN_CHARS,
	);
	let source = dense;
	let cut = followTail ? 0 : dense.length;
	if (source.length > budget) {
		if (followTail) {
			const start = source.length - budget;
			const newline = source.indexOf("\n", start);
			cut = newline === -1 ? start : newline + 1;
			if (cut < source.length) source = source.slice(cut);
			else cut = 0;
		} else {
			const newline = source.lastIndexOf("\n", budget);
			cut = newline === -1 ? budget : newline;
			source = source.slice(0, cut);
		}
	}
	const cacheKey = `${followTail ? "tail" : "head"}:${width}:${padding}:${cut}:${source}`;
	let entry = getCachedPreview(cacheKey);
	if (!entry) {
		entry = {
			lines: wrapTextWithAnsi(source.replace(/\t/g, "   "), contentWidth),
			hiddenOutside: followTail
				? cut > 0
					? countWrappedLines(dense.slice(0, cut), contentWidth)
					: 0
				: cut < dense.length
					? countWrappedLines(dense.slice(cut), contentWidth)
					: 0,
		};
		cachePreview(cacheKey, entry);
	}
	const hiddenLines = entry.hiddenOutside + Math.max(0, entry.lines.length - previewLines);
	const visible =
		hiddenLines > 0
			? followTail
				? entry.lines.slice(-previewLines)
				: entry.lines.slice(0, previewLines)
			: entry.lines;
	return { visible, hiddenLines };
}

function hiddenPreviewHint(
	hiddenLines: number,
	forceExpandHint = false,
	kind: "line" | "summary" = "line",
): { prefix: string; action: string; suffix: string } | undefined {
	const action = thinkingExpandAction() ?? "";
	if (hiddenLines > 0) {
		const noun =
			kind === "summary"
				? hiddenLines === 1
					? "summary"
					: "summaries"
				: hiddenLines === 1
					? "line"
					: "lines";
		// Follow the same convention as other hints: middle-dot separators, no commas or parentheses.
		return {
			prefix: ` · ${hiddenLines} more ${noun}${action ? " · " : ""}`,
			action,
			suffix: "",
		};
	}
	if (forceExpandHint && isToolTuiFullscreen()) {
		return { prefix: " · ", action: "click to show more", suffix: "" };
	}
	return undefined;
}

const expandedThinking = new Set<string>();
/** Fully expanded state (second-stage promotion after tail; short blocks already show full text in tail without entering this set). */
const fullExpandedThinking = new Set<string>();
const thinkingKey = (messageTimestamp: number, runStartIndex: number): string =>
	`${messageTimestamp}:${runStartIndex}`;

/** Collapsed preview + full expansion. In fullscreen, click hint to expand and click expanded card to collapse (ignored during text selection drag). */
export class ThinkingPreviewBlock implements Component {
	private heading: string;
	private text: string;
	private padding: number;
	readonly messageTimestamp: number;
	readonly runStartIndex: number;
	private style: (text: string) => string;
	private theme: Theme | undefined;
	private hintHovered = false;
	private markdownTheme: ConstructorParameters<typeof Markdown>[3] | undefined;
	private markdownTransform: ((markdown: string, availableWidth: number) => string) | undefined;
	/** Whether streaming active state follows the tail (visual scroll); fixed to head once finished. Rebuilt each `updateContent`; no cross-frame state leak. */
	private followTail: boolean;
	/** `undefined` = legacy raw preview mode; array = summary stream mode. */
	private summaryLines: string[] | undefined;
	/** Document mode: raw text is single source of truth; both collapsed and expanded views project from it. */
	private document: ThinkingDocument | undefined;
	/** Whether to allow raw thinking when expanded (used by legacy summary mode). */
	private showRawThinking: boolean;
	/** Active heading is recomputed on every render so the animation timer only needs `requestRender`. */
	private headingProvider: (() => string) | undefined;
	private documentMemo:
		| {
				width: number;
				expanded: boolean;
				hintHovered: boolean;
				heading: string;
				bodyKey: string;
				limit: number;
				documentMaxLines: number;
				theme: unknown;
				lines: string[];
		  }
		| undefined;
	private collapsedMemo:
		| {
				width: number;
				previewLines: number;
				hintHovered: boolean;
				expandAction: string | undefined;
				followTail: boolean;
				heading: string;
				summaryKey: string;
				summaryMode: boolean;
				lines: string[];
		  }
		| undefined;

	constructor(
		heading: string,
		text: string,
		padding: number,
		messageTimestamp: number,
		style: (text: string) => string,
		theme?: Theme,
		runStartIndex = 0,
		followTail = false,
		markdownTheme?: ConstructorParameters<typeof Markdown>[3],
		markdownTransform?: (markdown: string, availableWidth: number) => string,
		summaryLines?: string[],
		showRawThinking = false,
		headingProvider?: () => string,
		documentText?: string | ThinkingDocument,
	) {
		this.heading = heading;
		this.text = text;
		this.padding = padding;
		this.messageTimestamp = messageTimestamp;
		this.runStartIndex = runStartIndex;
		this.followTail = followTail;
		this.style = style;
		this.theme = theme;
		this.markdownTheme = markdownTheme;
		this.markdownTransform = markdownTransform;
		this.summaryLines = summaryLines;
		this.showRawThinking = showRawThinking;
		this.headingProvider = headingProvider;
		this.document =
			documentText === undefined
				? undefined
				: typeof documentText === "string"
					? parseThinkingDocument(documentText)
					: documentText;
	}

	/** Active blocks use `previewLines`; completed blocks use `completedPreviewLines` (`null` follows `previewLines`). */
	private effectivePreviewLines(): number {
		return this.followTail
			? config.previewLines
			: (config.completedPreviewLines ?? config.previewLines);
	}

	private paint(color: string, text: string): string {
		return this.theme && typeof this.theme.fg === "function"
			? this.theme.fg(color as never, text)
			: text;
	}

	/** Document mode: collapsed shows status line only; expanded renders the full document. */
	private documentMeta(): { action?: string } | undefined {
		// OpenCode-style collapse: do not preview body by default; show expand/collapse action only on hover.
		const action = this.hintHovered ? (this.expanded ? "collapse" : "expand") : undefined;
		return action ? { action } : undefined;
	}

	private documentHeadingLines(width: number, meta: { action?: string } | undefined): string[] {
		const left = this.headingProvider?.() ?? this.heading;
		const padding = this.padding;
		const contentWidth = Math.max(1, width - padding * 2);
		const metaText = meta?.action
			? ` ${this.paint("dim", "·")} ${this.paint("text", meta.action)}`
			: "";
		if (!metaText) {
			return new Text(truncateToWidth(left, contentWidth, "…"), padding, 0).render(width);
		}
		// Action is the click/state anchor and must stay visible at any width; truncate the left title first.
		const leftWidth = visibleWidth(left);
		const metaWidth = visibleWidth(metaText);
		const line =
			leftWidth + metaWidth > contentWidth
				? truncateToWidth(left, Math.max(0, contentWidth - metaWidth), "…") + metaText
				: left + metaText;
		return new Text(line, padding, 0).render(width);
	}

	private renderMarkdownBodyLines(body: string, width: number): string[] {
		if (hasCjkText(body) && !hasThinkingMarkdownStructure(body)) {
			return wrapPlainThinkingText(body, width).map((line) =>
				line ? this.paint("muted", line) : line,
			);
		}
		if (this.markdownTheme !== undefined) {
			try {
				return new Markdown(
					body,
					0,
					0,
					this.markdownTheme,
					{ color: (text) => this.paint("muted", text), italic: false },
					this.markdownTransform !== undefined ? { transform: this.markdownTransform } : undefined,
				).render(Math.max(1, width));
			} catch {
				// Fall back to plain text if theme isn't ready; never throw inside render.
			}
		}
		return wrapTextWithAnsi(body.replace(/\t/g, "   "), Math.max(1, width));
	}

	private renderDocumentSectionBody(body: string, width: number): string[] {
		return renderSectionMarkdownCached(
			body,
			width,
			this.followTail,
			this.theme,
			this.markdownTheme,
			() => this.renderMarkdownBodyLines(body, width),
		);
	}

	private renderDocumentSectionBlock(
		doc: ThinkingDocument,
		section: ThinkingSection,
		width: number,
		bodyWidth: number,
		gutter: string,
	): string[] {
		const cached = sectionBlockCache.get(section);
		if (
			cached &&
			cached.width === width &&
			cached.padding === this.padding &&
			cached.theme === this.theme &&
			cached.markdownTheme === this.markdownTheme &&
			cached.markdownTransform === this.markdownTransform
		) {
			return cached.lines;
		}
		const lines: string[] = [];
		const leftPad = this.padding > 0 ? " ".repeat(this.padding) : "";
		if (section.title) {
			for (const titleLine of wrapTextWithAnsi(section.title, bodyWidth)) {
				lines.push(leftPad + gutter + this.paint("text", titleLine));
			}
		}
		if (section.hasBody) {
			const body = thinkingSectionBody(doc, section);
			for (const bodyLine of this.renderDocumentSectionBody(body, bodyWidth)) {
				lines.push(leftPad + gutter + bodyLine);
			}
		}
		sectionBlockCache.set(section, {
			width,
			padding: this.padding,
			theme: this.theme,
			markdownTheme: this.markdownTheme,
			markdownTransform: this.markdownTransform,
			lines,
		});
		return lines;
	}

	private buildDocumentBodyLines(width: number): string[] {
		const doc = this.document;
		if (!doc) return [];
		const padding = this.padding;
		const contentWidth = Math.max(1, width - padding * 2);
		// Aligned with tool-card tree guide: `│` takes 1 col, keeping body aligned with tool-card titles.
		const gutterText = "│ ";
		const bodyWidth = Math.max(1, contentWidth - visibleWidth(gutterText));
		const gutter = this.paint("dim", gutterText);
		const leftPad = padding > 0 ? " ".repeat(padding) : "";
		const separator = leftPad + this.paint("dim", "│");
		const key = documentBodyCacheKey(this.messageTimestamp, this.runStartIndex);
		const global = hasThinkingLinkReferenceDefinition(doc.raw);
		const cached = documentBodyCaches.get(key);
		const reusable =
			cached !== undefined &&
			cached.width === width &&
			cached.padding === padding &&
			cached.theme === this.theme &&
			cached.markdownTheme === this.markdownTheme &&
			cached.markdownTransform === this.markdownTransform &&
			cached.global === global;

		if (global) {
			// Reference link definitions can span sections; per-section rendering would lose references—rare but must be correct.
			if (reusable && cached.raw === doc.raw) {
				touchDocumentBodyCache(key, cached);
				return cached.lines;
			}
			const lines = this.renderMarkdownBodyLines(doc.raw, width).map(
				(line) => leftPad + gutter + line,
			);
			const entry: DocumentBodyCacheEntry = {
				width,
				padding,
				theme: this.theme,
				markdownTheme: this.markdownTheme,
				markdownTransform: this.markdownTransform,
				global: true,
				raw: doc.raw,
				sections: [],
				starts: [],
				blockChars: [],
				lines,
				chars: lineChars(lines),
			};
			documentBodyCaches.set(key, entry);
			touchDocumentBodyCache(key, entry);
			return lines;
		}

		const rendered = doc.sections.filter(
			(section) => section.title !== undefined || section.hasBody,
		);
		if (!reusable) {
			const entry: DocumentBodyCacheEntry = {
				width,
				padding,
				theme: this.theme,
				markdownTheme: this.markdownTheme,
				markdownTransform: this.markdownTransform,
				global: false,
				raw: "",
				sections: [],
				starts: [],
				blockChars: [],
				lines: [],
				chars: 0,
			};
			documentBodyCaches.set(key, entry);
			touchDocumentBodyCache(key, entry);
			return this.appendDocumentSections(entry, doc, rendered, separator, gutter, bodyWidth);
		}

		touchDocumentBodyCache(key, cached);
		return this.appendDocumentSections(cached, doc, rendered, separator, gutter, bodyWidth);
	}

	/** Reuse section object identity: truncate and rebuild starting only from the first changed section. */
	private appendDocumentSections(
		entry: DocumentBodyCacheEntry,
		doc: ThinkingDocument,
		rendered: readonly ThinkingSection[],
		separator: string,
		gutter: string,
		bodyWidth: number,
	): string[] {
		const lines = entry.lines;
		const sections = entry.sections;
		const starts = entry.starts;
		const blockChars = entry.blockChars;
		const maxCommon = Math.min(sections.length, rendered.length);
		let common = 0;
		while (common < maxCommon && sections[common] === rendered[common]) common++;
		if (common === sections.length && common === rendered.length) return lines;

		if (common < sections.length) {
			for (let index = sections.length - 1; index >= common; index--) {
				entry.chars -= blockChars[index] ?? 0;
			}
			lines.length = starts[common] ?? 0;
			sections.length = common;
			starts.length = common;
			blockChars.length = common;
		}

		for (let index = common; index < rendered.length; index++) {
			const section = rendered[index]!;
			starts.push(lines.length);
			let added = 0;
			if (lines.length > 0) {
				lines.push(separator);
				added += separator.length;
			}
			for (const blockLine of this.renderDocumentSectionBlock(
				doc,
				section,
				entry.width,
				bodyWidth,
				gutter,
			)) {
				lines.push(blockLine);
				added += blockLine.length;
			}
			sections.push(section);
			blockChars.push(added);
			entry.chars += added;
		}
		return lines;
	}

	private renderDocument(width: number): string[] {
		const doc = this.document;
		if (!doc) return [];
		const padding = this.padding;
		const contentWidth = Math.max(1, width - padding * 2);
		const headingText = this.headingProvider?.() ?? this.heading;
		const meta = this.documentMeta();
		const activeLimit = Math.max(0, config.thinkingSummaryLimit ?? 0);
		const limit = this.followTail
			? activeLimit
			: Math.max(0, config.completedPreviewLines ?? activeLimit);
		const documentMaxLines = Math.max(0, config.thinkingDocumentMaxLines ?? 0);
		const collapsedBody = this.expanded || limit === 0 ? [] : latestThinkingLines(doc, limit);
		const bodyKey = this.expanded ? doc.raw : collapsedBody.join("\n");
		if (
			this.documentMemo?.width === width &&
			this.documentMemo.expanded === this.expanded &&
			this.documentMemo.hintHovered === this.hintHovered &&
			this.documentMemo.heading === headingText &&
			this.documentMemo.bodyKey === bodyKey &&
			this.documentMemo.limit === limit &&
			this.documentMemo.documentMaxLines === documentMaxLines &&
			this.documentMemo.theme === this.theme
		) {
			return this.documentMemo.lines;
		}

		const heading = this.documentHeadingLines(width, meta);
		if (!this.expanded) {
			const gutterText = "│ ";
			const gutter = this.paint("dim", gutterText);
			const bodyWidth = Math.max(1, contentWidth - visibleWidth(gutterText));
			const leftPad = padding > 0 ? " ".repeat(padding) : "";
			const body = collapsedBody.map(
				(line) => leftPad + gutter + this.paint("muted", truncateToWidth(line, bodyWidth, "…")),
			);
			const lines = body.length ? [...heading, ...body] : heading;
			this.documentMemo = {
				width,
				expanded: this.expanded,
				hintHovered: this.hintHovered,
				heading: headingText,
				bodyKey,
				limit,
				documentMaxLines,
				theme: this.theme,
				lines,
			};
			return lines;
		}

		const fullBody = this.buildDocumentBodyLines(width);
		const hidden = documentMaxLines > 0 ? Math.max(0, fullBody.length - documentMaxLines) : 0;
		const body = hidden > 0 ? fullBody.slice(-documentMaxLines) : fullBody;
		let lines: string[];
		if (!body.length) {
			lines = heading;
		} else if (hidden > 0) {
			const hintLine =
				(padding > 0 ? " ".repeat(padding) : "") +
				this.paint("dim", "│ ") +
				this.paint("dim", `… ${hidden} earlier lines hidden`);
			lines = [...heading, "", hintLine, ...body];
		} else {
			lines = [...heading, "", ...body];
		}
		this.documentMemo = {
			width,
			expanded: this.expanded,
			hintHovered: this.hintHovered,
			heading: headingText,
			bodyKey,
			limit,
			documentMaxLines,
			theme: this.theme,
			lines,
		};
		return lines;
	}

	/** Expanded state is shared by message timestamp + run index: even when panel relayout/content rebuild
	 *  replaces the instance, the old instance in layout and new instance in render share the same key. */
	get expanded(): boolean {
		return expandedThinking.has(`${this.messageTimestamp}:${this.runStartIndex}`);
	}

	setExpanded(expanded: boolean): void {
		const key = thinkingKey(this.messageTimestamp, this.runStartIndex);
		if (expanded) {
			if (!expandedThinking.has(key)) {
				expandedThinking.add(key);
			} else {
				// Step through tail -> full (Crush three-state); for short blocks tail is already full, so no visual change.
				fullExpandedThinking.add(key);
			}
		} else {
			expandedThinking.delete(key);
			fullExpandedThinking.delete(key);
			evictExpandedWraps(this.messageTimestamp, this.runStartIndex);
		}
		this.collapsedMemo = undefined;
		this.documentMemo = undefined;
	}

	setHintHovered(hovered: boolean): void {
		if (this.hintHovered !== hovered) {
			this.collapsedMemo = undefined;
			this.documentMemo = undefined;
		}
		this.hintHovered = hovered;
	}

	private headingLines(
		width: number,
		hiddenLines: number,
		padding: number,
		kind: "line" | "summary" = "line",
		headingText = this.headingProvider?.() ?? this.heading,
	): string[] {
		const hint = this.expanded
			? undefined
			: hiddenPreviewHint(
					hiddenLines,
					Boolean(this.text) && this.effectivePreviewLines() <= 0,
					kind,
				);
		if (!hint) return new Text(headingText, padding, 0).render(width);
		const rawHint = hint.prefix + hint.action + hint.suffix;
		const contentWidth = Math.max(1, width - padding * 2);
		const headingBudget = Math.max(0, contentWidth - visibleWidth(rawHint));
		const clipped =
			visibleWidth(headingText) > headingBudget
				? truncateToWidth(headingText, headingBudget, "")
				: headingText;
		const action = this.paint(this.hintHovered ? "text" : "dim", hint.action);
		return new Text(
			clipped + this.paint("dim", hint.prefix) + action + this.paint("dim", hint.suffix),
			padding,
			0,
		).render(width);
	}

	/** Summary stream: collapsed shows latest N entries, expanded shows all (bounded by expanded max lines). */
	private summaryBodyLines(
		width: number,
		padding: number,
		expanded: boolean,
	): { lines: string[]; hidden: number; tailHint?: string } {
		if (this.summaryLines === undefined) return { lines: [], hidden: 0 };
		const limit = expanded
			? Math.max(1, config.thinkingExpandedMaxLines ?? 200)
			: Math.max(1, config.thinkingSummaryLimit ?? 5);
		const hidden = Math.max(0, this.summaryLines.length - limit);
		const visible = hidden > 0 ? this.summaryLines.slice(-limit) : this.summaryLines;
		const contentWidth = Math.max(1, width - padding * 2);
		return {
			lines: visible.map(
				(summary) => `· ${truncateToWidth(summary, Math.max(1, contentWidth - 2), "…")}`,
			),
			hidden,
			tailHint: expanded && hidden > 0 ? `… ${hidden} earlier summaries hidden` : undefined,
		};
	}

	private bodyLines(
		width: number,
		padding: number,
	): { lines: string[]; hiddenLines: number; tailHint?: string; markdown?: boolean } {
		if (!this.text || (this.effectivePreviewLines() <= 0 && !this.expanded)) {
			return { lines: [], hiddenLines: 0 };
		}
		if (this.expanded) {
			// Finalized blocks use structured Markdown rendering (headings/lists/code blocks, incl. code-block border patch);
			// streaming deltas never enter Markdown, and collapsed preview stays plain text.
			// Fall back directly to plain text if theme isn't ready: never throw inside render.
			let full: string[];
			if (this.markdownTheme !== undefined) {
				try {
					full = renderExpandedMarkdown(
						this.messageTimestamp,
						this.runStartIndex,
						this.text,
						width,
						() =>
							new Markdown(
								this.text,
								0,
								0,
								this.markdownTheme!,
								{ color: (text) => this.style(text), italic: true },
								this.markdownTransform !== undefined
									? { transform: this.markdownTransform }
									: undefined,
							).render(Math.max(1, width)),
						this.theme,
					);
				} catch {
					full = wrapExpandedThinking(this.messageTimestamp, this.runStartIndex, this.text, width);
				}
			} else {
				full = wrapExpandedThinking(this.messageTimestamp, this.runStartIndex, this.text, width);
			}
			const cap = Math.max(1, config.thinkingExpandedMaxLines);
			// Oversized blocks first show a tail window + top hint (Crush tail-window), then advance to full; short blocks show full directly.
			if (
				full.length > cap &&
				!fullExpandedThinking.has(thinkingKey(this.messageTimestamp, this.runStartIndex))
			) {
				return {
					lines: full.slice(-cap),
					hiddenLines: 0,
					tailHint: `… ${full.length - cap} earlier lines hidden`,
					markdown: this.markdownTheme !== undefined,
				};
			}
			return { lines: full, hiddenLines: 0, markdown: this.markdownTheme !== undefined };
		}
		const preview = layoutThinkingPreview(
			this.text,
			width,
			padding,
			this.followTail,
			this.effectivePreviewLines(),
		);
		return { lines: preview.visible, hiddenLines: preview.hiddenLines };
	}

	render(width: number) {
		if (this.document) return this.renderDocument(width);
		if (this.expanded) {
			const innerWidth = Math.max(1, width - 2);
			const summaryMode = this.summaryLines !== undefined && !this.showRawThinking;
			let heading: string[];
			let bodyLines: string[];
			let tailHint: string | undefined;
			if (summaryMode) {
				const body = this.summaryBodyLines(innerWidth, 0, true);
				heading = this.headingLines(innerWidth, 0, 0, "summary");
				bodyLines = body.lines.map((line) => this.style(line));
				tailHint = body.tailHint;
			} else {
				const body = this.bodyLines(innerWidth, 0);
				heading = this.headingLines(innerWidth, 0, 0);
				// Markdown lines already carry theme styling (`defaultTextStyle` applies thinking color), so don't double-wrap;
				// plain-text path keeps outer thinking style.
				bodyLines = body.markdown ? body.lines : body.lines.map((line) => this.style(line));
				tailHint = body.tailHint;
			}
			const inner = tailHint
				? [...heading, this.paint("dim", tailHint), ...bodyLines]
				: bodyLines.length
					? [...heading, ...bodyLines]
					: heading;
			const bgFn =
				this.theme && typeof this.theme.bg === "function"
					? (text: string) => this.theme!.bg(TOOL_CARD_BG_SLOT.success, text)
					: undefined;
			const box = new Box(1, 1, bgFn);
			box.addChild({
				render: () => inner,
				invalidate() {},
			});
			return box.render(width);
		}

		const expandAction = thinkingExpandAction();
		const summaryMode = this.summaryLines !== undefined;
		const headingText = this.headingProvider?.() ?? this.heading;
		const summaryBody = summaryMode ? this.summaryBodyLines(width, this.padding, false) : undefined;
		const rawBody = summaryMode ? undefined : this.bodyLines(width, this.padding);
		const bodyLines = summaryBody?.lines ?? rawBody?.lines ?? [];
		const hiddenCount = summaryBody?.hidden ?? rawBody?.hiddenLines ?? 0;
		const summaryKey = summaryMode ? bodyLines.join("\n") : "";
		if (
			this.collapsedMemo?.width === width &&
			this.collapsedMemo.previewLines === this.effectivePreviewLines() &&
			this.collapsedMemo.hintHovered === this.hintHovered &&
			this.collapsedMemo.expandAction === expandAction &&
			this.collapsedMemo.followTail === this.followTail &&
			this.collapsedMemo.heading === headingText &&
			this.collapsedMemo.summaryKey === summaryKey &&
			this.collapsedMemo.summaryMode === summaryMode
		) {
			return this.collapsedMemo.lines;
		}

		const heading = this.headingLines(
			width,
			hiddenCount,
			this.padding,
			summaryMode ? "summary" : "line",
			headingText,
		);
		const lines = bodyLines.length
			? [
					...heading,
					...bodyLines.map((line) => padPreviewLine(this.style(line), width, this.padding)),
				]
			: heading;
		this.collapsedMemo = {
			width,
			previewLines: this.effectivePreviewLines(),
			hintHovered: this.hintHovered,
			expandAction,
			followTail: this.followTail,
			heading: headingText,
			summaryKey,
			summaryMode,
			lines,
		};
		return lines;
	}

	invalidate() {
		this.collapsedMemo = undefined;
		this.documentMemo = undefined;
	}
}

function parseSummaryPart(text: string): SummaryPart | undefined {
	const match = /^\s*\*\*([^\n]+?)\*\*[ \t]*(?:\r?\n(?:\r?\n)?([\s\S]*))?\s*$/.exec(text);
	if (!match) return undefined;
	return { title: match[1].trim(), body: (match[2] ?? "").trim() };
}

/**
 * Strict heading check for completed blocks (opencode style): `**title**` must be followed by
 * a double newline or end of input, otherwise treat it as bold emphasis inside prose. Streaming
 * heuristics remain permissive for immediate title updates.
 */
function parseStrictSummaryPart(text: string): SummaryPart | undefined {
	const match = /^\s*\*\*([^\n*]+?)\*\*[ \t]*(?:\r?\n\r?\n|\s*$)([\s\S]*?)\s*$/.exec(text);
	if (!match) return undefined;
	const title = match[1].trim();
	if (!title) return undefined;
	return { title, body: (match[2] ?? "").trim() };
}

/** Drop ellipsis-only noise lines (like Gemini/Kimi) so they don't occupy the preview window; keep blank lines for paragraphs. */
function stripNoiseLines(text: string): string {
	return text
		.split(/\r\n|\r|\n/)
		.filter((line) => !/^\s*\.+\s*$/.test(line))
		.join("\n")
		.trim();
}

function parseLatestStreamingSummary(text: string): SummaryPart | undefined {
	// Providers do not consistently insert a blank line between streamed
	// summary parts, so accept a bold title at the start of any source line.
	const titlePattern = /(?:^|\r?\n)\s*\*\*([^\n*]+?)\*\*[ \t]*(?:\r?\n)?/g;
	let latest: RegExpExecArray | undefined;
	let match: RegExpExecArray | null = titlePattern.exec(text);
	while (match !== null) {
		latest = match;
		match = titlePattern.exec(text);
	}
	if (!latest) return parseSummaryPart(text);

	return {
		title: latest[1].trim(),
		body: text.slice(latest.index + latest[0].length).trim(),
	};
}

/** Redaction placeholder: stripped before rendering; empty shells fall back to neutral heading without expandability. */
function isOpenAiResponsesMessage(message: AssistantMessage) {
	return (
		message.api === "openai-responses" ||
		message.api === "openai-codex-responses" ||
		message.api === "azure-openai-responses"
	);
}

function getLatestOpenAiSummary(thinkingSignature: string | undefined): SummaryPart | undefined {
	if (!thinkingSignature) return undefined;

	try {
		const item = JSON.parse(thinkingSignature) as {
			type?: unknown;
			summary?: Array<{ type?: unknown; text?: unknown }>;
		};
		if (item.type !== "reasoning" || !Array.isArray(item.summary)) {
			return undefined;
		}

		for (let i = item.summary.length - 1; i >= 0; i--) {
			const part = item.summary[i];
			if (part.type !== "summary_text" || typeof part.text !== "string") {
				continue;
			}
			const parsed = parseSummaryPart(part.text);
			if (parsed) return parsed;
		}
	} catch {
		// Invalid or provider-specific signatures use the generic fallback.
	}
	return undefined;
}

const WIDGET_ID = "compact-thinking-render-loop";

/** Thinking title badge: matches spinner glyph frames / `✻ Turn took` line (`U+273B`) for consistency. */
const THINKING_BADGE = "✻ ";
/**
 * Active state uses OpenCode-style braille snake dots (10-frame loop).
 *
 * The working spinner below uses star glyphs; using braille dots here clearly separates
 * "content is thinking" from "status is running" without looking like a second star spinner.
 */
const THINKING_SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const THINKING_SPINNER_STEP_MS = 90;

export function thinkingSpinnerGlyph(elapsedMs: number): string {
	const step = Math.floor(Math.max(0, elapsedMs) / THINKING_SPINNER_STEP_MS);
	return THINKING_SPINNER_FRAMES[step % THINKING_SPINNER_FRAMES.length]!;
}

/** Minimum duration to display: sub-second thinking omits duration (same as Crush 0s suppression), keeping neutral title only. */
const THINKING_DURATION_MIN_MS = 1000;

// Inlined from upstream `index.ts` (includes subagent fork patch).
function createTransform(
	messageType: "assistant" | "assistant-thinking",
	self: AssistantInternals,
) {
	// Same chaining semantics as Pi's built-in `applyMarkdownTransformers`:
	// keep current markdown on exception and proceed to the next transformer.
	return (markdown: string, availableWidth: number): string => {
		let out = markdown;
		for (const transformer of self.markdownTransformers ?? []) {
			try {
				const result = transformer(out, {
					messageType,
					isStreaming: self.isStreaming,
					availableWidth,
				});
				if (typeof result === "string") out = result;
			} catch {
				// Keep current markdown and continue.
			}
		}
		return out;
	};
}

function compactThinking(pi: ExtensionAPI): boolean {
	const prototype = getAssistantMessagePrototype() as PatchedPrototype | undefined;
	if (!prototype || typeof prototype.updateContent !== "function") return false;
	const originalUpdateContent = prototype.updateContent;

	activeThinkingStateQuery = (messageTimestamp) =>
		activeThinking?.messageTimestamp === messageTimestamp;
	activeThinkingAnimationFrameQuery = () => animationFrame;
	activeThinkingQuery = (messageTimestamp) => {
		let total = 0;
		const durations = completedDurations.get(messageTimestamp);
		if (durations) {
			for (const duration of durations.values()) total += duration;
		}
		if (activeThinking?.messageTimestamp === messageTimestamp) {
			total += Math.max(1, Date.now() - activeThinking.startedAt);
		}
		return total > 0 ? total : undefined;
	};

	const completedDurations = new Map<number, Map<number, number>>();
	const streamingComponents = new Set<AssistantMessageComponentLike>();
	let activeThinking: ActiveThinking | undefined;
	let activeTheme: Theme | undefined;
	let activeTui: RenderTui | undefined;
	let latestComponent: AssistantMessageComponentLike | undefined;
	let latestComponentTimestamp: number | undefined;
	let animationTimer: ReturnType<typeof setInterval> | undefined;
	let animationFrame = 0;
	let compactSummaryActive = false;
	let patchInstalled = true;
	const thinkingDocuments = new Map<string, ThinkingDocumentBuilder>();

	function thinkingStyle(text: string) {
		return styleCompactThinkingText(text, activeTheme);
	}

	/** Active title uses the same sweep shimmer as compact summary; falls back to static dim when disabled. */
	function activeThinkingStyle(text: string) {
		if (config.thinkingLiveSummary === false) return thinkingStyle(text);
		return animateCompactThinkingText(text, activeTheme, animationFrame);
	}

	/** Active heading + duration are computed on render so timer ticks only need `requestRender` to advance seconds. */
	function activeThinkingHeading(title: string): string {
		const elapsed = activeThinking ? Math.max(1, Date.now() - activeThinking.startedAt) : undefined;
		const durationText =
			elapsed !== undefined && elapsed >= THINKING_DURATION_MIN_MS
				? formatThoughtDuration(elapsed)
				: undefined;
		return (
			activeThinkingStyle(`${THINKING_BADGE}${title}`) +
			(durationText ? thinkingStyle(` · ${durationText}`) : "")
		);
	}

	function documentAccent(text: string): string {
		return activeTheme && typeof activeTheme.fg === "function"
			? activeTheme.fg("accent", text)
			: text;
	}

	function documentStatusStyle(text: string): string {
		return activeTheme && typeof activeTheme.fg === "function"
			? activeTheme.fg("text", text)
			: text;
	}

	function documentHeadingStyle(text: string): string {
		return activeTheme && typeof activeTheme.fg === "function"
			? activeTheme.fg("muted", text)
			: text;
	}

	function documentDim(text: string): string {
		return activeTheme && typeof activeTheme.fg === "function" ? activeTheme.fg("dim", text) : text;
	}

	/** Document-mode active heading: OpenCode-style braille snake dots, with static status word and section title. */
	function activeDocumentHeading(label: string, title?: string): string {
		const elapsed = activeThinking ? Math.max(1, Date.now() - activeThinking.startedAt) : undefined;
		const durationText =
			elapsed !== undefined && elapsed >= THINKING_DURATION_MIN_MS
				? formatThoughtDuration(elapsed)
				: undefined;
		const badge = documentAccent(`${elapsed !== undefined ? thinkingSpinnerGlyph(elapsed) : "✻"} `);
		return (
			badge +
			documentStatusStyle(label) +
			(title ? `${documentDim(" · ")}${documentHeadingStyle(title)}` : "") +
			(durationText ? documentDim(` · ${durationText}`) : "")
		);
	}

	function getCompletedDuration(messageTimestamp: number, startIndex: number, endIndex: number) {
		const durations = completedDurations.get(messageTimestamp);
		if (!durations) return undefined;
		for (let index = endIndex; index >= startIndex; index--) {
			const duration = durations.get(index);
			if (duration !== undefined) return duration;
		}
		return undefined;
	}

	function isActiveRun(message: AssistantMessage, startIndex: number, endIndex: number) {
		return (
			activeThinking?.messageTimestamp === message.timestamp &&
			activeThinking.contentIndex >= startIndex &&
			activeThinking.contentIndex <= endIndex
		);
	}

	/**
	 * Cache incremental document builders per run: streaming re-parses only the last section instead of
	 * scanning the full text every frame. Text rewinds/replacements fall back to full parsing inside the builder.
	 */
	function getThinkingDocument(
		messageTimestamp: number,
		runStartIndex: number,
		text: string,
	): ThinkingDocument {
		const key = thinkingKey(messageTimestamp, runStartIndex);
		let builder = thinkingDocuments.get(key);
		if (!builder) {
			builder = new ThinkingDocumentBuilder();
			thinkingDocuments.set(key, builder);
		}
		const document = builder.update(text);
		if (thinkingDocuments.size > 512 && thinkingDocuments.keys().next().value !== key) {
			const oldest = thinkingDocuments.keys().next().value;
			if (oldest !== undefined) thinkingDocuments.delete(oldest);
		}
		return document;
	}

	prototype.updateContent = function patchedUpdateContent(
		message: AssistantMessage,
		isStreaming?: boolean,
	) {
		// Transcript browser copy: leave thinking blocks untouched and do not track as latest message.
		if (isTranscriptComponent(this)) {
			originalUpdateContent.call(this, message, isStreaming);
			return;
		}
		const component = this as AssistantMessageComponentLike;
		const self = this as unknown as AssistantInternals;
		// Missing `isStreaming` would cause mermaid to flicker with premature streaming renders.
		self.isStreaming = isStreaming ?? self.isStreaming;
		self.lastMessage = message;
		latestComponent = component;
		latestComponentTimestamp = message.timestamp;

		// Visible mode is intentionally untouched: Shift+Tab restores Pi's exact
		// built-in Thinking Markdown renderer, including every OpenAI summary stage.
		if (!self.hideThinkingBlock) {
			originalUpdateContent.call(this, message, self.isStreaming);
			return;
		}

		if (activeThinking?.messageTimestamp === message.timestamp) {
			streamingComponents.add(component);
		}

		self.contentContainer.clear();
		const hasActiveThinking =
			activeThinking?.messageTimestamp === message.timestamp &&
			message.content.some((content) => content.type === "thinking");
		const hasVisibleContent =
			hasActiveThinking ||
			message.content.some(
				(content) =>
					(content.type === "text" && content.text.trim()) ||
					(content.type === "thinking" && content.thinking.trim()),
			);
		// Reserve Pi's normal leading spacer even before the first thinking token.
		// This prevents the placeholder heading from jumping down one row when
		// summary/body content begins streaming.
		if (hasVisibleContent) self.contentContainer.addChild(new Spacer(1));

		for (let i = 0; i < message.content.length; i++) {
			const content = message.content[i];

			if (content.type === "text" && content.text.trim()) {
				self.contentContainer.addChild(
					new Markdown(content.text.trim(), self.outputPad, 0, self.markdownTheme, undefined, {
						transform: createTransform("assistant", self),
					}),
				);
				continue;
			}

			if (content.type !== "thinking") continue;

			const runStartIndex = i;
			const hasVisibleContentBefore = message.content
				.slice(0, runStartIndex)
				.some(
					(previous) =>
						(previous.type === "text" && previous.text.trim()) ||
						(previous.type === "thinking" && previous.thinking.trim()),
				);
			const thinkingBlocks: string[] = [];
			let latestSummary: SummaryPart | undefined;
			let latestSummaryFromSignature = false;
			for (; i < message.content.length; i++) {
				const thinkingContent = message.content[i];
				if (thinkingContent.type !== "thinking") break;
				const thinking = thinkingContent.thinking.trim();
				if (!thinking) continue;
				thinkingBlocks.push(thinking);

				if (config.useSummaryTitlesAsThinkingTitle && isOpenAiResponsesMessage(message)) {
					const contentIsActive =
						activeThinking?.messageTimestamp === message.timestamp &&
						activeThinking.contentIndex === i;
					// During streaming, thinkingSignature may contain only the previously
					// completed summary parts. Prefer the live text so a newly arriving
					// title immediately replaces the old one instead of appearing in its
					// preview body. Once complete, the structured signature is canonical.
					if (contentIsActive) {
						const streamed = parseLatestStreamingSummary(thinking);
						if (streamed !== undefined) {
							latestSummary = streamed;
						} else {
							const structured = getLatestOpenAiSummary(thinkingContent.thinkingSignature);
							if (structured !== undefined) {
								latestSummary = structured;
								latestSummaryFromSignature = true;
							}
						}
					} else {
						const structured = getLatestOpenAiSummary(thinkingContent.thinkingSignature);
						if (structured !== undefined) {
							latestSummary = structured;
							latestSummaryFromSignature = true;
						} else {
							const streamed = parseLatestStreamingSummary(thinking);
							if (streamed !== undefined) latestSummary = streamed;
						}
					}
				}
			}
			const runEndIndex = i - 1;
			i--;
			// Keep this run-scoped snapshot: a timestamp-only render query would mark
			// earlier thinking runs active when one message alternates text and thinking.
			const active = isActiveRun(message, runStartIndex, runEndIndex);
			// OpenAI can spend several seconds reasoning before it emits the first
			// summary token. Keep an empty active block visible as animated
			// "Thinking..." during that otherwise silent interval.
			if (thinkingBlocks.length === 0 && !active) continue;
			if (hasVisibleContentBefore) {
				self.contentContainer.addChild(new Spacer(1));
			}

			const elapsedMs = activeThinking
				? Math.max(1, Date.now() - activeThinking.startedAt)
				: undefined;
			const completedMs = getCompletedDuration(message.timestamp, runStartIndex, runEndIndex);
			const durationMs = active ? elapsedMs : completedMs;
			// P0-1: Omit duration for sub-second thinking, keeping neutral heading only.
			const durationText =
				durationMs !== undefined && durationMs >= THINKING_DURATION_MIN_MS
					? formatThoughtDuration(durationMs)
					: undefined;
			const fullText = thinkingBlocks.join("\n\n");
			// Non-signature titles use strict validation (P0-4); also enables titles for non-OpenAI messages.
			// Do not extract titles when disabled (respects `useSummaryTitlesAsThinkingTitle=false`).
			// P0-2/P0-3: Strip redaction markers and noise lines before assembly.
			const strictSummary =
				latestSummaryFromSignature || !config.useSummaryTitlesAsThinkingTitle
					? undefined
					: parseStrictSummaryPart(fullText);
			const documentSource = stripNoiseLines(fullText.replace(THINKING_REDACTED_RE, ""));
			const documentMode = config.thinkingLiveSummary !== false;
			const document = documentMode
				? getThinkingDocument(message.timestamp, runStartIndex, documentSource)
				: undefined;
			const rawBody = stripNoiseLines(
				(latestSummary?.body ?? strictSummary?.body ?? fullText).replace(THINKING_REDACTED_RE, ""),
			);

			let heading: string;
			let headingProvider: (() => string) | undefined;
			// Active heading is computed during render so the animation timer doesn't rebuild the content tree every frame.
			if (documentMode) {
				const currentTitle = config.useSummaryTitlesAsThinkingTitle
					? ((document ? thinkingDocumentCurrentTitle(document) : undefined) ??
						latestSummary?.title)
					: undefined;
				if (active) {
					const rawLabel = self.hiddenThinkingLabel || "Thinking…";
					const label = rawLabel === "Thinking..." ? "Thinking…" : rawLabel;
					headingProvider = () => activeDocumentHeading(label, currentTitle);
					heading = headingProvider();
				} else {
					const completedTitle = durationText ? `Thought for ${durationText}` : "Thought";
					heading =
						documentAccent(THINKING_BADGE) +
						documentStatusStyle(completedTitle) +
						(currentTitle ? `${documentDim(" · ")}${documentHeadingStyle(currentTitle)}` : "");
				}
			} else if (active && latestSummary) {
				const title = latestSummary.title;
				headingProvider = () => activeThinkingHeading(title);
				heading = headingProvider();
			} else if (active) {
				const label = self.hiddenThinkingLabel || "Thinking...";
				// Default copy uses CC-style single-char ellipsis; custom `hiddenThinkingLabel` is kept verbatim with badge prepended.
				const displayLabel = label === "Thinking..." ? "Thinking…" : label;
				headingProvider = () => activeThinkingHeading(displayLabel);
				heading = headingProvider();
			} else {
				// Completed compact blocks use one provider-independent status line.
				// Without a duration record (aborted stream / old session / missing entry or index mismatch), do not fall back
				// to loading copy `"Thinking..."`: use `Thought for Xs` when exact duration exists, else strictly validated title or `"Thought"`.
				const completedTitle =
					durationText !== undefined
						? `Thought for ${durationText}`
						: ((latestSummaryFromSignature ? latestSummary?.title : undefined) ??
							strictSummary?.title ??
							"Thought");
				heading = thinkingStyle(`${THINKING_BADGE}${completedTitle}`);
			}
			const previewSource = rawBody;
			self.contentContainer.addChild(
				new ThinkingPreviewBlock(
					heading,
					previewSource,
					self.outputPad,
					message.timestamp,
					thinkingStyle,
					activeTheme,
					runStartIndex,
					// Follow tail while active (scroll with new content), lock to head once finished.
					active,
					self.markdownTheme,
					createTransform("assistant-thinking", self),
					undefined,
					config.showRawThinking === true,
					headingProvider,
					document,
				),
			);

			const hasVisibleContentAfter = message.content
				.slice(i + 1)
				.some(
					(next) =>
						(next.type === "text" && next.text.trim()) ||
						(next.type === "thinking" && next.thinking.trim()),
				);
			if (hasVisibleContentAfter) self.contentContainer.addChild(new Spacer(1));
		}

		const hasToolCalls = message.content.some((content) => content.type === "toolCall");
		self.hasToolCalls = hasToolCalls;

		if (message.stopReason === "length") {
			self.contentContainer.addChild(new Spacer(1));
			self.contentContainer.addChild(
				new Text(
					activeTheme
						? activeTheme.fg(
								"error",
								"Error: Model stopped because it reached the maximum output token limit. The response may be incomplete.",
							)
						: "Error: Model stopped because it reached the maximum output token limit. The response may be incomplete.",
					self.outputPad,
					0,
				),
			);
		} else if (!hasToolCalls) {
			if (message.stopReason === "aborted") {
				const abortMessage =
					message.errorMessage && message.errorMessage !== "Request was aborted"
						? message.errorMessage
						: "Operation aborted";
				self.contentContainer.addChild(new Spacer(1));
				self.contentContainer.addChild(
					new Text(
						activeTheme ? activeTheme.fg("error", abortMessage) : abortMessage,
						self.outputPad,
						0,
					),
				);
			} else if (message.stopReason === "error") {
				const errorMessage = message.errorMessage || "Unknown error";
				self.contentContainer.addChild(new Spacer(1));
				self.contentContainer.addChild(
					new Text(
						activeTheme
							? activeTheme.fg("error", `Error: ${errorMessage}`)
							: `Error: ${errorMessage}`,
						self.outputPad,
						0,
					),
				);
			}
		}
	};
	const installedUpdateContent = prototype.updateContent;
	(installedUpdateContent as any)[COMPACT_THINKING_PATCH_KEY] = true;
	(installedUpdateContent as any)[PATCH_NAME_KEY] = "compact-thinking";
	(installedUpdateContent as any)[PROTOTYPE_ORIGINAL_KEY] = originalUpdateContent;

	function ensureAnimationTimer() {
		// `reduceAnimations`: skip starting the frame loop; thinking title/duration still update via `message_update`
		// (data stream is intact), just without proactive `requestRender` animation frames.
		if (animationTimer || config.reduceAnimations) return;
		animationTimer = setInterval(() => {
			animationFrame++;
			// Title/duration are computed in `ThinkingPreviewBlock.render`, so animation frames only `requestRender`.
			// Rebuild content tree only every 4 frames, mainly for summary chunk closing and idle detection;
			// new tokens still trigger `updateContent` immediately via `message_update`.
			if (animationFrame % 4 === 1) {
				for (const component of streamingComponents) {
					const self = component as unknown as AssistantInternals;
					if (self.lastMessage) self.updateContent(self.lastMessage);
				}
			}
			activeTui?.requestRender();
		}, config.animationIntervalMs);
	}

	function stopAnimationTimerIfIdle() {
		if (activeThinking || compactSummaryActive || !animationTimer) return;
		clearInterval(animationTimer);
		animationTimer = undefined;
	}

	activeCompactSummarySetter = (active) => {
		compactSummaryActive = active;
		if (active) ensureAnimationTimer();
		else stopAnimationTimerIfIdle();
		activeTui?.requestRender();
	};

	function startThinking(message: AssistantMessage, contentIndex: number) {
		activeThinking = {
			messageTimestamp: message.timestamp,
			contentIndex,
			startedAt: Date.now(),
		};
		streamingComponents.clear();
		animationFrame = 0;

		// Depending on event-listener order, Pi may have rendered the empty
		// thinking_start partial just before this extension receives the event.
		// Re-render that component immediately so users do not wait for the first
		// summary delta before seeing the animation.
		if (latestComponent && latestComponentTimestamp === message.timestamp) {
			streamingComponents.add(latestComponent);
			const self = latestComponent as unknown as AssistantInternals;
			self.updateContent(message);
			activeTui?.requestRender();
		}

		if (animationTimer) clearInterval(animationTimer);
		animationTimer = undefined;
		ensureAnimationTimer();
	}

	function finishThinking() {
		if (!activeThinking) return;
		const finished = activeThinking;
		const durationMs = Math.max(1, Date.now() - finished.startedAt);
		let durations = completedDurations.get(finished.messageTimestamp);
		if (!durations) {
			durations = new Map();
			completedDurations.set(finished.messageTimestamp, durations);
		}
		durations.set(finished.contentIndex, durationMs);
		pi.appendEntry(DURATION_ENTRY_TYPE, {
			messageTimestamp: finished.messageTimestamp,
			contentIndex: finished.contentIndex,
			durationMs,
		} as DurationEntryData);

		activeThinking = undefined;
		stopAnimationTimerIfIdle();

		const components = [...streamingComponents];
		streamingComponents.clear();
		for (const component of components) {
			const self = component as unknown as AssistantInternals;
			if (self.lastMessage) self.updateContent(self.lastMessage);
		}
		activeTui?.requestRender();
	}

	// ---- fork patch: keep thinking animation alive during subagent tool execution ----

	// Subagent tools can run for minutes: keep the thinking loading animation
	// alive for the whole execution and only finalize once the tool ends or the
	// model emits the next text/thinking boundary.
	function resumeAgentThinking(message: AssistantMessage | undefined) {
		if (activeThinking) return;
		const content = message?.content;
		if (!Array.isArray(content)) return;
		const index = content.findIndex((item) => item?.type === "thinking");
		if (index < 0) return;
		startThinking(message as AssistantMessage, index);
	}

	function messageHasAgentTool(message: AssistantMessage | undefined) {
		return (
			Array.isArray(message?.content) &&
			message.content.some(
				(content) =>
					content?.type === "toolCall" &&
					(content.name === "Agent" ||
						content.name === "Agents" ||
						content.arguments?.subagent_type != null),
			)
		);
	}

	pi.on("message_update", (event) => {
		if (event.message.role !== "assistant") return;
		const update = event.assistantMessageEvent;

		if (update.type === "thinking_start") {
			if (activeThinking?.messageTimestamp === event.message.timestamp) {
				// Some Responses-compatible providers emit a fresh thinking_start for
				// each summary/reasoning item even though no text or tool boundary has
				// ended the visible Thinking run. Follow the new content block without
				// resetting the run's original start time.
				activeThinking.contentIndex = update.contentIndex;
			} else {
				if (activeThinking) finishThinking();
				startThinking(event.message, update.contentIndex);
			}
		} else if (update.type === "thinking_delta") {
			if (!activeThinking) {
				startThinking(event.message, update.contentIndex);
			} else if (activeThinking.messageTimestamp === event.message.timestamp) {
				activeThinking.contentIndex = update.contentIndex;
			}
		} else if (update.type === "text_start") {
			finishThinking();
		} else if (update.type === "toolcall_start" || update.type === "toolcall_delta") {
			if (messageHasAgentTool(event.message)) {
				resumeAgentThinking(event.message);
			} else {
				finishThinking();
			}
		}
		// Do not finalize on thinking_end alone. OpenAI Responses providers can
		// close one reasoning item and immediately open another for the next
		// summary while Pi still renders both as one contiguous Thinking run.
		// A text/tool transition or message_end is the actual visible boundary.
	});

	// OpenAI-compatible providers may not close reasoning until the response ends.
	pi.on("tool_execution_start", (event: any) => {
		if (event.toolName === "Agent" || event.toolName === "Agents") {
			const lastMessage = (latestComponent as unknown as { lastMessage?: AssistantMessage })
				?.lastMessage;
			resumeAgentThinking(lastMessage);
		} else {
			finishThinking();
		}
	});
	pi.on("tool_execution_end", (event: any) => {
		if (event.toolName === "Agent" || event.toolName === "Agents") finishThinking();
	});
	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant") return;
		// Agent tool runs after message_end; keep the ticker until tool_execution_end
		// or the next text/thinking boundary.
		if (messageHasAgentTool(event.message)) return;
		finishThinking();
	});

	pi.on("session_start", (_event, ctx) => {
		restoreDurationEntries(ctx.sessionManager.getBranch(), completedDurations);
		thinkingDocuments.clear();
		activeTheme = ctx.ui.theme;
		if (ctx.mode !== "tui") return;

		// An empty widget gives the animation loop access to requestRender without
		// enabling terminal mouse reporting or intercepting native scrollback input.
		// `setWidget`'s factory executes synchronously; the patch is already installed here.
		ctx.ui.setWidget(WIDGET_ID, (tui) => {
			activeTui = tui;
			return { render: () => [], invalidate() {} };
		});

		// On reload/resume, Pi rebuilds chat components with the original prototype before `session_start`
		// (`rebuildChatFromMessages` / `renderCurrentSessionState`). The shared `refreshMountedTranscript`
		// walks the mounted tree to repaint them, restoring compact rendering, persisted durations, and tool call display.
		refreshMountedTranscript(activeTui);
		activeTui?.requestRender(true);
	});

	pi.on("session_tree", (_event, ctx) => {
		restoreDurationEntries(ctx.sessionManager.getBranch(), completedDurations);
		thinkingDocuments.clear();
		refreshMountedTranscript(activeTui);
		activeTui?.requestRender(true);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		finishThinking();
		activeThinkingQuery = undefined;
		activeThinkingStateQuery = undefined;
		activeThinkingAnimationFrameQuery = undefined;
		activeCompactSummarySetter = undefined;
		compactSummaryActive = false;
		if (animationTimer) clearInterval(animationTimer);
		animationTimer = undefined;
		activeTui = undefined;
		activeTheme = undefined;
		latestComponent = undefined;
		latestComponentTimestamp = undefined;
		completedDurations.clear();
		thinkingDocuments.clear();
		streamingComponents.clear();
		expandedThinking.clear();
		fullExpandedThinking.clear();
		clearThinkingPreviewCache();
		if (ctx.mode === "tui") ctx.ui.setWidget(WIDGET_ID, undefined);

		if (patchInstalled) {
			if (prototype.updateContent === installedUpdateContent) {
				const wrappedOriginal = (originalUpdateContent as any)[PROTOTYPE_ORIGINAL_KEY];
				prototype.updateContent =
					typeof wrappedOriginal === "function" ? wrappedOriginal : originalUpdateContent;
			}
			patchInstalled = false;
		}
	});
	return true;
}

type CompactThinkingOwner = {
	owner: object;
	stop(event?: any, ctx?: any): void;
};

type UpstreamHandler = (event: any, ctx: any) => void;

export function installCompactThinking(
	pi: ExtensionAPI,
	initialConfig: CompactThinkingConfig,
): CompactThinkingController {
	const owner = {};
	let session: { event: any; ctx: any } | undefined;
	let active = false;
	// Stable pi.on wrappers delegate here so activate/reload never double-binds.
	const delegates = new Map<string, UpstreamHandler>();
	const boundEvents = new Set<string>();

	const restoreAllDurations = (ctx: any): any => {
		const sessionManager = ctx?.sessionManager;
		if (!sessionManager || typeof sessionManager.getEntries !== "function") return ctx;
		return {
			...ctx,
			sessionManager: {
				...sessionManager,
				getBranch: () => sessionManager.getEntries(),
			},
		};
	};

	const bind = (eventName: string) => {
		if (boundEvents.has(eventName)) return;
		boundEvents.add(eventName);
		pi.on(eventName as any, (e: any, ctx: any) => {
			if (!active) return;
			const handler = delegates.get(eventName);
			if (!handler) return;
			handler(e, eventName === "session_tree" ? restoreAllDurations(ctx) : ctx);
		});
	};

	const stop = (event?: any, ctx?: any) => {
		if (!active) return;
		active = false;
		const shutdown = delegates.get("session_shutdown");
		delegates.clear();
		shutdown?.(event ?? session?.event ?? {}, ctx ?? session?.ctx ?? { mode: "rpc", ui: {} });
		if (patchRegistry.get<CompactThinkingOwner>(COMPACT_THINKING_OWNER)?.owner === owner)
			patchRegistry.delete(COMPACT_THINKING_OWNER);
	};

	const activate = (event: any, ctx: any) => {
		// Headless subagent runtimes share this process. Never steal the parent
		// TUI prototype patch or kill its thinking ticker.
		if (ctx?.mode !== "tui") return;

		patchRegistry.get<CompactThinkingOwner>(COMPACT_THINKING_OWNER)?.stop(event, ctx);
		session = { event, ctx };

		// Configuration is managed centrally by claude-code-style; override library defaults on load.
		// Reset library defaults first so tests/sub-runtimes don't inherit toggles from a previous session.
		Object.assign(config, COMPACT_THINKING_DEFAULTS, initialConfig);
		delegates.clear();

		const installedThinking = compactThinking({
			on(eventName: string, handler: UpstreamHandler) {
				if (eventName === "session_start") {
					// Already inside session_start — run immediately.
					handler(event, restoreAllDurations(ctx));
					return;
				}
				if (eventName === "session_shutdown") {
					delegates.set(eventName, handler);
					return;
				}
				delegates.set(eventName, handler);
				bind(eventName);
			},
			appendEntry: (...args: any[]) => (pi.appendEntry as any)(...args),
		} as unknown as ExtensionAPI);

		// Pi internal APIs missing: don't take over thinking rendering; keep native output.
		if (!installedThinking) {
			delegates.clear();
			return;
		}

		active = true;
		patchRegistry.install(COMPACT_THINKING_OWNER, { owner, stop });
	};

	pi.on("session_start", (event, ctx) => {
		session = { event, ctx };
		activate(event, ctx);
	});
	pi.on("session_shutdown", (event, ctx) => {
		if (patchRegistry.get<CompactThinkingOwner>(COMPACT_THINKING_OWNER)?.owner === owner)
			stop(event, ctx);
		session = undefined;
	});

	return {
		updateConfig(next) {
			Object.assign(initialConfig, next);
			Object.assign(config, next);
		},
		getMessageThinkingDurationMs(messageTimestamp) {
			return activeThinkingQuery?.(messageTimestamp);
		},
		isMessageThinkingActive(messageTimestamp) {
			return activeThinkingStateQuery?.(messageTimestamp) ?? false;
		},
		getThinkingAnimationFrame() {
			return activeThinkingAnimationFrameQuery?.() ?? 0;
		},
		setCompactSummaryActive(active) {
			activeCompactSummarySetter?.(active);
		},
	};
}
