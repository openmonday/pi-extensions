/**
 * Thinking document model.
 *
 * Raw thinking text is the single source of truth; this builds a lightweight section index
 * shared between the collapsed preview and expanded document. Section bodies are tracked via
 * offsets into the raw string without copying reasoning text.
 *
 * Parsing rules stay conservative:
 * - `**Title**` / `# Title` must stand alone on a line outside code fences;
 * - `**Title**` must also sit on a block boundary: preceded by a blank line or fence end,
 *   and followed by a blank line or end of document (`**Lead**\nbody` is a single paragraph
 *   in CommonMark and does not start a new section);
 * - Without headings, split into one section per blank-line-delimited paragraph;
 * - Blank lines/headings inside fences are preserved as code without splitting.
 */
import { visibleWidth } from "@earendil-works/pi-tui";

export type ThinkingSection = {
	title?: string;
	/** Start offset of section in `raw` (heading line or paragraph start). */
	start: number;
	/** Body start offset; points to line after heading for titled sections, or paragraph start otherwise. */
	bodyStart: number;
	bodyEnd: number;
	/** Precomputed during parsing whether non-empty body exists, avoiding re-slicing/trimming on every render. */
	hasBody: boolean;
};

export type ThinkingDocument = {
	raw: string;
	sections: ThinkingSection[];
};

const MAX_TITLE_WIDTH = 80;

function isFenceLine(line: string): boolean {
	return /^\s*(?:```|~~~)/.test(line);
}

const graphemeSegmenter =
	typeof Intl.Segmenter === "function"
		? new Intl.Segmenter(undefined, { granularity: "grapheme" })
		: undefined;

/** Split by grapheme clusters so ZWJ emoji and combining marks are not torn in half. */
function splitGraphemes(text: string): string[] {
	if (!graphemeSegmenter) return Array.from(text);
	return Array.from(graphemeSegmenter.segment(text), (part) => part.segment);
}

function parseTitleLine(line: string): string | undefined {
	const trimmed = line.trim();
	if (!trimmed) return undefined;

	const bold = /^\*\*([^\n*][^\n]*?)\*\*\s*$/.exec(trimmed);
	if (bold) {
		const title = bold[1]!.trim();
		return title && visibleTitleWidth(title) <= MAX_TITLE_WIDTH ? title : undefined;
	}

	const heading = /^#{1,6}\s+(.+?)\s*$/.exec(trimmed);
	if (heading) {
		const title = heading[1]!.replace(/\s+#+\s*$/, "").trim();
		return title && visibleTitleWidth(title) <= MAX_TITLE_WIDTH ? title : undefined;
	}

	return undefined;
}

function visibleTitleWidth(text: string): number {
	// Avoid pulling pi-tui's `visibleWidth` into this pure parsing module just for titles; count non-ASCII roughly as 2 columns.
	let width = 0;
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		width += code > 0xff ? 2 : 1;
	}
	return width;
}

type LineSpan = { text: string; start: number; end: number };

function splitLineSpans(raw: string): LineSpan[] {
	const spans: LineSpan[] = [];
	let start = 0;
	for (let index = 0; index <= raw.length; index++) {
		if (index !== raw.length && raw[index] !== "\n") continue;
		spans.push({ text: raw.slice(start, index), start, end: index });
		start = index + 1;
	}
	return spans;
}

/**
 * Whether a bold line is genuinely a section heading (conservative rule).
 *
 * In CommonMark, `**Lead**\nbody` is a single paragraph, and a bold line whose previous line is not
 * a block boundary is likewise just emphasis. Only a standalone bold line with blank line/fence end
 * before it and blank line/EOF after it counts as a heading, avoiding misclassifying mid-paragraph emphasis.
 *
 * ATX headings (`# ...`) are block-level syntax on their own and remain permissive without requiring blank lines.
 */
function isTitleBoundary(lines: LineSpan[], index: number): boolean {
	const text = lines[index]!.text.trim();
	if (/^#{1,6}\s/.test(text)) return true;

	const previous = index > 0 ? lines[index - 1] : undefined;
	const previousIsBlockStart =
		previous === undefined || previous.text.trim() === "" || isFenceLine(previous.text);
	if (!previousIsBlockStart) return false;

	const next = lines[index + 1];
	return next === undefined || next.text.trim() === "";
}

export function parseThinkingDocument(input: string): ThinkingDocument {
	const raw = input.replace(/\r\n?/g, "\n");
	const lines = splitLineSpans(raw);
	const sections: ThinkingSection[] = [];

	let current:
		| {
				title?: string;
				start: number;
				bodyStart: number;
		  }
		| undefined;
	let inFence = false;

	const hasBody = (start: number, end: number): boolean => raw.slice(start, end).trim().length > 0;

	const push = (bodyEnd: number) => {
		if (!current) return;
		const body = hasBody(current.bodyStart, bodyEnd);
		if (current.title === undefined && !body) {
			current = undefined;
			return;
		}
		sections.push({
			title: current.title,
			start: current.start,
			bodyStart: current.bodyStart,
			bodyEnd,
			hasBody: body,
		});
		current = undefined;
	};

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!;
		const trimmed = line.text.trim();

		if (isFenceLine(line.text)) {
			if (!current) {
				current = { start: line.start, bodyStart: line.start };
			}
			inFence = !inFence;
			continue;
		}

		if (!inFence) {
			const title = parseTitleLine(line.text);
			if (title && isTitleBoundary(lines, index)) {
				push(line.start);
				const nextLine = lines[index + 1];
				current = {
					title,
					start: line.start,
					bodyStart: nextLine ? nextLine.start : raw.length,
				};
				continue;
			}

			// Plain text: blank lines are paragraph boundaries. Blank lines inside titled sections are kept as body whitespace.
			if (!trimmed && current && current.title === undefined) {
				push(line.start);
				const nextLine = lines[index + 1];
				if (nextLine) current = { start: nextLine.start, bodyStart: nextLine.start };
				continue;
			}
		}

		if (!current) {
			current = { start: line.start, bodyStart: line.start };
		}
	}

	push(raw.length);

	if (sections.length === 0) {
		sections.push({ start: 0, bodyStart: 0, bodyEnd: raw.length, hasBody: false });
	}

	return { raw, sections };
}

export function thinkingSectionBody(doc: ThinkingDocument, section: ThinkingSection): string {
	return doc.raw.slice(section.bodyStart, section.bodyEnd).trim();
}

/** Last section with a heading; returns `undefined` if there is no provider heading. */
export function thinkingDocumentTitle(doc: ThinkingDocument): string | undefined {
	for (let index = doc.sections.length - 1; index >= 0; index--) {
		const title = doc.sections[index]!.title;
		if (title) return title;
	}
	return undefined;
}

/** Current section heading: only used when the last section itself has a heading, avoiding showing a stale heading as active. */
export function thinkingDocumentCurrentTitle(doc: ThinkingDocument): string | undefined {
	return doc.sections.at(-1)?.title;
}

/** Last section that has body content. */
export function thinkingDocumentLastBodySection(
	doc: ThinkingDocument,
): ThinkingSection | undefined {
	for (let index = doc.sections.length - 1; index >= 0; index--) {
		const section = doc.sections[index]!;
		if (section.hasBody) return section;
	}
	return undefined;
}

const COLLAPSE_MARKDOWN_PREFIX_RE =
	/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+|```[^\n]*$|~~~[^\n]*$)/u;

function cleanCollapsedLine(line: string): string | undefined {
	const trimmed = line.trim();
	if (!trimmed || isFenceLine(trimmed)) return undefined;
	const stripped = trimmed
		.replace(COLLAPSE_MARKDOWN_PREFIX_RE, "")
		.replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
	return stripped || undefined;
}

/**
 * Latest body line(s) for collapsed view: takes trailing non-empty lines from the last section with body.
 * Only strips markup and collapses whitespace (no generative summarization), keeping content faithful to raw text.
 *
 * Defaults to 1 line, so when there are no code fences it scans backward from the tail to avoid splitting
 * a long reasoning block just to discard lines; falls back to forward scan with fence tracking when fences exist.
 */
export function latestThinkingLines(doc: ThinkingDocument, limit = 1): string[] {
	const section = thinkingDocumentLastBodySection(doc);
	if (!section || limit <= 0) return [];
	const body = thinkingSectionBody(doc, section);

	if (!body.includes("```") && !body.includes("~~~")) {
		const lines: string[] = [];
		let end = body.length;
		while (end > 0 && lines.length < limit) {
			const newline = body.lastIndexOf("\n", end - 1);
			const start = newline + 1;
			const line = cleanCollapsedLine(body.slice(start, end));
			if (line) lines.push(line);
			if (newline < 0) break;
			end = newline;
		}
		lines.reverse();
		return lines;
	}

	const lines: string[] = [];
	let inFence = false;
	for (const rawLine of body.split("\n")) {
		if (isFenceLine(rawLine)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		const line = cleanCollapsedLine(rawLine);
		if (line) lines.push(line);
	}
	if (lines.length === 0) return [];
	return lines.slice(-Math.max(1, limit));
}

export function thinkingDocumentSectionCount(doc: ThinkingDocument): number {
	let count = 0;
	for (const section of doc.sections) {
		if (section.title !== undefined || section.hasBody) count++;
	}
	return count;
}

function isAppendOnly(previous: string, next: string): boolean {
	if (previous.length === 0) return true;
	if (next.length < previous.length) return false;
	if (next.length === previous.length) return next === previous;
	const sampleLength = Math.min(64, previous.length);
	return (
		next.slice(0, sampleLength) === previous.slice(0, sampleLength) &&
		next.slice(previous.length - sampleLength, previous.length) ===
			previous.slice(previous.length - sampleLength)
	);
}

/**
 * Incremental document builder for streaming thinking.
 *
 * Only the last section grows on append, so updates re-parse only the tail and reuse earlier
 * section objects. Falls back to full parsing if text is replaced or shrinks.
 */
export class ThinkingDocumentBuilder {
	private text = "";
	private document: ThinkingDocument = { raw: "", sections: [] };

	update(input: string): ThinkingDocument {
		const raw = input.replace(/\r\n?/g, "\n");
		if (raw === this.text) return this.document;

		if (!isAppendOnly(this.text, raw) || this.document.sections.length === 0) {
			this.text = raw;
			this.document = parseThinkingDocument(raw);
			return this.document;
		}

		this.text = raw;
		const previous = this.document;
		const last = previous.sections[previous.sections.length - 1]!;
		const tailStart = last.start;
		const tail = parseThinkingDocument(raw.slice(tailStart));
		const adjusted = tail.sections.map((section) => ({
			...section,
			start: section.start + tailStart,
			bodyStart: section.bodyStart + tailStart,
			bodyEnd: section.bodyEnd + tailStart,
		}));
		if (adjusted.length === 1) {
			// Common path: the last section keeps growing; replace only the last item, keeping earlier section references intact.
			this.document = {
				raw,
				sections: [...previous.sections.slice(0, -1), adjusted[0]!],
			};
			return this.document;
		}
		this.document = {
			raw,
			sections: [...previous.sections.slice(0, -1), ...adjusted],
		};
		return this.document;
	}

	reset(): void {
		this.text = "";
		this.document = { raw: "", sections: [] };
	}
}

/** CJK line-start/end kinsoku rules: keep closing punctuation off line starts and opening punctuation off line ends. */
const CJK_CLOSING_PUNCTUATION = new Set(Array.from("。，、；：！？）》】」』”’"));
const CJK_OPENING_PUNCTUATION = new Set(Array.from("（【「『“‘"));
const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/u;

function isAsciiWordChar(char: string): boolean {
	return /[A-Za-z0-9_]$/.test(char);
}

function wrapPlainThinkingLine(line: string, width: number): string[] {
	if (!line) return [""];
	const chars = splitGraphemes(line);
	const out: string[] = [];
	let current: string[] = [];
	let currentWidth = 0;

	const flush = () => {
		const text = current.join("").replace(/\s+$/u, "");
		out.push(text);
		current = [];
		currentWidth = 0;
	};

	for (let index = 0; index < chars.length; index++) {
		const char = chars[index]!;
		if (current.length === 0 && /\s/u.test(char)) continue;
		const charWidth = Math.max(1, visibleWidth(char));
		if (currentWidth + charWidth <= width) {
			current.push(char);
			currentWidth += charWidth;
			continue;
		}

		// Closing punctuation must not start the next line: carry the previous character onto the next line with it.
		if (CJK_CLOSING_PUNCTUATION.has(char) && current.length > 1) {
			let carried = current.pop()!;
			// Two-char CJK words: carry one extra char on punctuation overflow to avoid splitting a pair right before punctuation.
			const previous = current[current.length - 1];
			if (CJK_RE.test(carried) && previous && CJK_RE.test(previous) && current.length > 1) {
				carried = current.pop()! + carried;
			}
			currentWidth -= Math.max(1, visibleWidth(carried));
			flush();
			current = [carried, char];
			currentWidth = Math.max(1, visibleWidth(carried)) + charWidth;
			continue;
		}

		// When the next char is closing punctuation, avoid splitting a two-char CJK word right before it.
		const nextChar = chars[index + 1];
		if (
			CJK_RE.test(char) &&
			nextChar !== undefined &&
			CJK_CLOSING_PUNCTUATION.has(nextChar) &&
			current.length > 1
		) {
			const carried = current.pop()!;
			currentWidth -= Math.max(1, visibleWidth(carried));
			flush();
			current = [carried, char];
			currentWidth = Math.max(1, visibleWidth(carried)) + charWidth;
			continue;
		}

		// Opening punctuation must not stay at the end of the previous line: carry it with following text.
		let carriedOpening = "";
		const last = current[current.length - 1];
		if (last && CJK_OPENING_PUNCTUATION.has(last)) {
			carriedOpening = current.pop()!;
			currentWidth -= Math.max(1, visibleWidth(carriedOpening));
		}

		// Prefer breaking ASCII words at spaces to avoid splitting mid-word.
		if (!carriedOpening && isAsciiWordChar(char)) {
			const joined = current.join("");
			const space = joined.lastIndexOf(" ");
			if (space > 0) {
				const head = joined.slice(0, space).replace(/\s+$/u, "");
				const tail = joined.slice(space + 1);
				if (head && tail) {
					out.push(head);
					current = [...Array.from(tail), char];
					currentWidth = visibleWidth(tail) + charWidth;
					continue;
				}
			}
		}

		if (!carriedOpening && /\s/u.test(char)) {
			flush();
			continue;
		}

		flush();
		current = carriedOpening ? [carriedOpening, char] : [char];
		currentWidth = (carriedOpening ? visibleWidth(carriedOpening) : 0) + charWidth;
	}

	if (current.length > 0) flush();
	return out.length > 0 ? out : [""];
}

/**
 * Plain-text thinking wrapping (used when there is no Markdown structure).
 * Splits by visible width with CJK kinsoku punctuation handling; use pi-tui's `wrapTextWithAnsi` for ANSI text.
 */
export function wrapPlainThinkingText(text: string, width: number): string[] {
	const contentWidth = Math.max(1, width);
	const lines: string[] = [];
	for (const line of text.split("\n")) {
		lines.push(...wrapPlainThinkingLine(line.replace(/\t/g, "   "), contentWidth));
	}
	return lines;
}

/** Whether text contains Markdown syntax; only pure prose uses CJK-aware wrapping. */
export function hasThinkingMarkdownStructure(text: string): boolean {
	return (
		/(^|\n)\s*(?:```|~~~|#{1,6}\s|[-*+]\s|\d+[.)]\s|>)/u.test(text) ||
		/`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|\[[^\]]+\]\([^)]+\)/u.test(text)
	);
}

/**
 * Whether text contains reference-style link definitions (`[label]: url` outside fences).
 *
 * Each section renders independently, so definitions in another section would break link resolution;
 * when detected, the expanded document falls back to single-pass full rendering for correctness.
 */
export function hasThinkingLinkReferenceDefinition(text: string): boolean {
	// Most thinking has no reference links; short-circuit with a cheap substring check before line scanning.
	if (!text.includes("]:")) return false;
	let inFence = false;
	for (const line of text.split("\n")) {
		if (isFenceLine(line)) {
			inFence = !inFence;
			continue;
		}
		if (!inFence && /^ {0,3}\[[^\]\n]+\]:/u.test(line)) return true;
	}
	return false;
}

export function hasCjkText(text: string): boolean {
	return CJK_RE.test(text);
}
