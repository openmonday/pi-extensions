import { Text, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { config } from "../../config/config.ts";
import { sanitizeToolResultText } from "../../utils/tool-result-sanitize.ts";
import { expandedLineLimit } from "../transcript/scope.ts";
import { createCodeBlockHighlighter } from "./diff/diff-highlight.ts";
import { showMoreHintText } from "./names.ts";
import { renderCollapsedToolResult, toolViewportWidth } from "./result.ts";

export class ExpandedToolResultText {
	private text: string;
	private prefix: string;
	private normalizedText: string;
	private cachedWidth: number | undefined;
	private cachedLines: string[] | undefined;

	constructor(text: string, prefix: string) {
		this.text = text;
		this.prefix = prefix;
		this.normalizedText = text.replace(/\t/g, "   ").replace(/\n+$/, "");
	}

	setText(text: string): void {
		if (this.text === text) return;
		this.text = text;
		this.normalizedText = text.replace(/\t/g, "   ").replace(/\n+$/, "");
		this.invalidate();
	}

	setPrefix(prefix: string): void {
		if (this.prefix === prefix) return;
		this.prefix = prefix;
		this.invalidate();
	}

	render(width: number): string[] {
		if (this.cachedLines !== undefined && this.cachedWidth === width) return this.cachedLines;

		const prefixWidth = visibleWidth(this.prefix);
		const contentWidth = Math.max(1, width - prefixWidth);
		const lines = wrapTextWithAnsi(this.normalizedText, contentWidth).map((line) =>
			truncateToWidth(this.prefix + line, width, ""),
		);
		this.cachedWidth = width;
		this.cachedLines = lines;
		return lines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}
}

/** Expand hint next to trailing `… N more lines`, clicked to open full preview. */

export type ToolIoSection = "input" | "output";

// Module-local token: /reload creates a fresh token, so stale view instances are
// replaced instead of retaining their old render implementation.
const EXPANDED_TOOL_IO_VIEW_GENERATION = Symbol("ccstyle-expanded-tool-io-view");

/**
 * Expanded tool body with clear Input / Output sections (Grok Build–style).
 *
 * Visual frame (flushLeft=true: leading indent is handled by outer Box(1,1) so ├/└ aligns with the title checkmark):
 * ├ Input  click to show more
 * │ path: src/a.ts
 * │
 * └ Output  click to show more
 *   result line…
 *
 * Reused across re-renders via context.lastComponent when possible.
 */
export class ExpandedToolIoView {
	readonly [EXPANDED_TOOL_IO_VIEW_GENERATION] = true;
	private inputBody: string;
	private outputBody: string;
	private isError: boolean;
	private theme: any;
	private maxOutputLines: number;
	private maxInputLines: number;
	private cachedWidth: number | undefined;
	private cachedLines: string[] | undefined;
	private hoveredSection: ToolIoSection | null = null;
	/** Which sections currently show the show-more affordance (after last render). */
	private truncated: { input: boolean; output: boolean } = { input: false, output: false };
	/** 0-based header line indexes that carry show-more after last render. */
	private showMoreHeaderRows: { input?: number; output?: number } = {};
	/** Highlighted code block inside Input (e.g. codemode `code`): overrides default dim/muted styling. */
	private inputCode?:
		| {
				startLine: number;
				language: string;
				standalone: boolean;
				code: string;
				theme: unknown;
				rows: () => string[];
		  }
		| undefined;

	/** flushLeft: render flush left (outer Box provides 1-cell pad); false keeps 1 leading space. */
	private flushLeft: boolean;
	/** Trailing note (e.g. shell duration). Attached to Output's show-more row, or its own row when absent.
	 * Pass a getter to re-evaluate each frame and re-render only on change (live elapsed seconds). */
	private footer: string | (() => string | undefined) | undefined;
	/** Previous evaluated footer text, used to detect footer changes. */
	private footerText: string | undefined;

	constructor(
		theme: any,
		inputBody: string,
		outputBody: string,
		isError: boolean,
		maxOutputLines = config.expandedOutputMaxLines,
		maxInputLines = config.expandedInputMaxLines,
		flushLeft = false,
	) {
		this.theme = theme;
		this.inputBody = inputBody;
		this.outputBody = outputBody;
		this.isError = isError;
		this.maxOutputLines = Math.max(1, maxOutputLines);
		this.maxInputLines = Math.max(1, maxInputLines);
		this.flushLeft = flushLeft;
	}

	setContent(
		inputBody: string,
		outputBody: string,
		isError: boolean,
		maxOutputLines?: number,
		maxInputLines?: number,
		flushLeft?: boolean,
	): void {
		const nextOut =
			maxOutputLines !== undefined ? Math.max(1, maxOutputLines) : this.maxOutputLines;
		const nextIn = maxInputLines !== undefined ? Math.max(1, maxInputLines) : this.maxInputLines;
		const nextFlush = flushLeft !== undefined ? flushLeft : this.flushLeft;
		if (
			this.inputBody === inputBody &&
			this.outputBody === outputBody &&
			this.isError === isError &&
			this.maxOutputLines === nextOut &&
			this.maxInputLines === nextIn &&
			this.flushLeft === nextFlush
		) {
			return;
		}
		this.inputBody = inputBody;
		this.outputBody = outputBody;
		this.isError = isError;
		this.maxOutputLines = nextOut;
		this.maxInputLines = nextIn;
		this.flushLeft = nextFlush;
		this.invalidate();
	}

	getInputBody(): string {
		return this.inputBody;
	}

	/**
	 * Register a code block inside Input: synchronous cli-highlight baseline with async Shiki
	 * upgrade that triggers redraw via invalidate. Built once per (code, theme); view caches rows per width.
	 */
	setInputCode(block: InputCodeBlock | undefined): void {
		if (!block) {
			if (this.inputCode) {
				this.inputCode = undefined;
				this.invalidate();
			}
			return;
		}
		if (this.inputCode?.code === block.code && this.inputCode.theme === this.theme) {
			this.inputCode.startLine = block.startLine;
			this.inputCode.standalone = block.standalone;
			return;
		}
		this.inputCode = {
			startLine: block.startLine,
			language: block.language,
			standalone: block.standalone,
			code: block.code,
			theme: this.theme,
			rows: createCodeBlockHighlighter(block.code, block.language, this.theme, () => {
				// View's own line cache + outer tool card (clear paint cache and requestRender)
				this.invalidate();
				invalidateIoView(this);
			}),
		};
		this.invalidate();
	}

	/**
	 * When the entire Input is a code block, return its language and code so full preview
	 * can fence it (modal renders Markdown via Pi's highlightCode). Returns undefined if mixed with other fields.
	 */
	getInputCodeFence(): { language: string; code: string } | undefined {
		const block = this.inputCode;
		return block?.standalone ? { language: block.language, code: block.code } : undefined;
	}

	/** Styled content for a source line inside the code block (leading indent stripped); undefined if outside. */
	private inputCodeLine(sourceIndex: number): string | undefined {
		const block = this.inputCode;
		if (!block) return undefined;
		const offset = sourceIndex - block.startLine;
		if (offset < 0) return undefined;
		const rows = block.rows();
		return offset < rows.length ? rows[offset] : undefined;
	}

	getOutputBody(): string {
		return this.outputBody.trim() ? this.outputBody : "Done";
	}

	setHoveredSection(section: ToolIoSection | null): void {
		if (this.hoveredSection === section) return;
		this.hoveredSection = section;
		this.invalidate();
	}

	/** Trailing note (duration, etc.). Attached to show-more row, or its own row if none. */
	setFooter(text: string | (() => string | undefined) | undefined): void {
		if (this.footer === text) return;
		this.footer = text;
		this.invalidate();
	}

	getHoveredSection(): ToolIoSection | null {
		return this.hoveredSection;
	}

	/** True when the plain truncation footer carries show-more. Input continuation carries │, Output does not. */
	matchShowMoreLine(plainLine: string): ToolIoSection | null {
		const line = plainLine.replace(/\x1b\[[0-9;]*m/g, "");
		if (!line.includes(` · ${showMoreHintText()}`) || !/\d+ more lines/.test(line)) return null;
		if (this.truncated.input && line.includes("│")) return "input";
		if (this.truncated.output) return "output";
		return null;
	}

	/** Precise header rows marked for show-more hit testing (last render). */
	showMoreHeaderLineIndexes(): ReadonlyArray<{ section: ToolIoSection; line: number }> {
		const out: Array<{ section: ToolIoSection; line: number }> = [];
		if (this.showMoreHeaderRows.input !== undefined) {
			out.push({ section: "input", line: this.showMoreHeaderRows.input });
		}
		if (this.showMoreHeaderRows.output !== undefined) {
			out.push({ section: "output", line: this.showMoreHeaderRows.output });
		}
		return out;
	}

	/** Column range (1-based, visible cells) of show-more on a rendered header, if present. */
	showMoreHitbox(plainLine: string): { startCol: number; endCol: number } | null {
		const line = plainLine.replace(/\x1b\[[0-9;]*m/g, "");
		const label = ` · ${showMoreHintText()}`;
		const idx = line.lastIndexOf(label);
		if (idx < 0) return null;
		const before = line.slice(0, idx);
		const startCol = visibleWidth(before) + 1;
		const endCol = startCol + visibleWidth(label) - 1;
		return { startCol, endCol };
	}

	render(width: number): string[] {
		// `footer` can be a getter (live duration); re-evaluate each frame and drop line cache on change.
		const footer = typeof this.footer === "function" ? this.footer() : this.footer;
		if (footer !== this.footerText) {
			this.footerText = footer;
			this.cachedLines = undefined;
		}
		if (this.cachedLines !== undefined && this.cachedWidth === width) {
			return withIoViewMarkers(this, this.cachedLines);
		}

		const theme = this.theme;
		const safeWidth = Math.max(1, Math.floor(width));
		// flushLeft: flush left (outer Box handles 1-cell pad); otherwise keep 1 leading space
		const lead = this.flushLeft ? "" : " ";
		const rail = `${lead}│ `;
		const railWidth = visibleWidth(rail);
		const bodyWidth = toolViewportWidth(safeWidth);
		const contentWidth = Math.max(1, bodyWidth - railWidth);
		const bodyColor = this.isError ? "error" : "toolOutput";
		const lines: string[] = [];
		this.truncated = { input: false, output: false };
		this.showMoreHeaderRows = {};

		const pushHeader = (corner: "├" | "└", label: string) => {
			const mark = theme.fg("dim", `${lead}${corner} `);
			const title = theme.fg(
				"accent",
				typeof theme.bold === "function" ? theme.bold(label) : label,
			);
			lines.push(truncateToWidth(mark + title, safeWidth, ""));
		};

		const pushRailLine = (styledContent: string, continued = true) => {
			// Continuation rail; Output body indents 2 spaces past └ (+ optional lead)
			const prefix = continued ? rail : `${lead}  `;
			lines.push(truncateToWidth(theme.fg("dim", prefix) + styledContent, safeWidth, ""));
		};

		const pushBody = (
			body: string,
			opts: {
				input?: boolean;
				limit: number;
				continued?: boolean;
				section: ToolIoSection;
				/** Note attached to the show-more row (e.g. shell duration), inserted before expand hint. */
				footerNote?: string;
			},
		): boolean /* truncated */ => {
			const raw = body.replace(/\t/g, "   ").replace(/\n+$/, "");
			if (!raw.trim()) {
				pushRailLine(theme.fg("dim", "(empty)"), opts.continued);
				return false;
			}
			const sourceLines = raw.split("\n");
			const wrapped: string[] = [];
			for (const [index, source] of sourceLines.entries()) {
				if (opts.input) {
					// Use highlighted version for code block lines (indent stripped); default dim/muted otherwise
					wrapped.push(...wrapInputLine(source, contentWidth, theme, this.inputCodeLine(index)));
					continue;
				}
				const styled = theme.fg(bodyColor, source);
				const parts = wrapTextWithAnsi(styled, contentWidth);
				if (parts.length === 0) wrapped.push(styled);
				else wrapped.push(...parts);
			}
			// Prefer source-line count so plain multi-line dumps always cap, even when
			// theme/wrap measurements disagree slightly.
			const truncated = wrapped.length > opts.limit || sourceLines.length > opts.limit;
			const visible = truncated ? wrapped.slice(0, Math.min(opts.limit, wrapped.length)) : wrapped;
			for (const line of visible) pushRailLine(line, opts.continued);
			if (truncated) {
				const hidden = Math.max(0, wrapped.length - visible.length);
				if (hidden > 0) {
					// Ellipsis already conveys "more"; omit leading + before count.
					const note = opts.footerNote ? theme.fg("dim", ` · ${opts.footerNote}`) : "";
					// Highlight hint text only on hover; keep the dot dim (matching group hint).
					const more =
						theme.fg("dim", " ·") +
						theme.fg(
							this.hoveredSection === opts.section ? "text" : "dim",
							` ${showMoreHintText()}`,
						);
					pushRailLine(theme.fg("dim", `… ${hidden} more lines`) + note + more, opts.continued);
					this.showMoreHeaderRows[opts.section] = lines.length - 1;
				}
			}
			return truncated;
		};

		const hasInput = this.inputBody.trim().length > 0;
		const outputText = this.getOutputBody();

		// Decide show-more from the same truncation rules as pushBody.
		const inputWouldTruncate =
			hasInput &&
			bodyExceedsLineLimit(
				this.inputBody,
				this.maxInputLines,
				contentWidth,
				true,
				theme,
				bodyColor,
				(inputIndex: number) => this.inputCodeLine(inputIndex),
			);
		const outputWouldTruncate = bodyExceedsLineLimit(
			outputText,
			this.maxOutputLines,
			contentWidth,
			false,
			theme,
			bodyColor,
		);

		if (hasInput) {
			this.truncated.input = inputWouldTruncate;
			pushHeader("├", "Input");
			pushBody(this.inputBody, {
				input: true,
				limit: this.maxInputLines,
				continued: true,
				section: "input",
			});
			this.truncated.output = outputWouldTruncate;
			pushHeader("└", "Output");
			pushBody(outputText, {
				limit: this.maxOutputLines,
				continued: false,
				section: "output",
				footerNote: footer,
			});
		} else {
			this.truncated.output = outputWouldTruncate;
			pushHeader("└", "Output");
			pushBody(outputText, {
				limit: this.maxOutputLines,
				continued: false,
				section: "output",
				footerNote: footer,
			});
		}

		// Attach duration to Output's show-more row (keeping hint at end of line, matching collapsed);
		// append its own row only when untruncated. Appended last so earlier row indexes stay valid.
		if (footer && this.showMoreHeaderRows.output === undefined) {
			pushRailLine(theme.fg("muted", footer), false);
		}

		this.cachedWidth = width;
		this.cachedLines = lines;
		return withIoViewMarkers(this, lines);
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}
}

export function isExpandedToolIoView(value: unknown): value is ExpandedToolIoView {
	return Boolean(
		value &&
			typeof value === "object" &&
			(value as ExpandedToolIoView)[EXPANDED_TOOL_IO_VIEW_GENERATION] === true &&
			typeof (value as ExpandedToolIoView).getInputBody === "function" &&
			typeof (value as ExpandedToolIoView).getOutputBody === "function" &&
			typeof (value as ExpandedToolIoView).setHoveredSection === "function" &&
			typeof (value as ExpandedToolIoView).render === "function",
	);
}

/** Input row coloring: split `key: value` into dim key + muted value; whole line muted otherwise. */
function styleInputSourceLine(line: string, theme: any): string {
	const match = line.match(/^([A-Za-z_][\w.-]*)(:\s*)(.*)$/);
	if (!match) return theme.fg("muted", line);
	const [, key, sep, rest] = match;
	return theme.fg("dim", key + sep) + theme.fg("muted", rest ?? "");
}

/**
 * Wrap one Input source line. Unchanged without `styledBody` (other tools unaffected);
 * for code blocks (`styledBody` = highlighted, indent-stripped line), continuation lines
 * preserve source leading indent so they are not misread flush against the rail:
 * strip leading indent before wrapping at reduced width, then prepend it to every wrapped row.
 * Shared with `bodyExceedsLineLimit` so line-limit checks stay consistent with rendering.
 */
function wrapInputLine(
	source: string,
	contentWidth: number,
	theme: any,
	styledBody?: string,
): string[] {
	if (styledBody === undefined) {
		const styled = styleInputSourceLine(source, theme);
		const parts = wrapTextWithAnsi(styled, contentWidth);
		return parts.length ? parts : [styled];
	}
	const lead = /^[ \t]*/.exec(source)?.[0] ?? "";
	const leadWidth = visibleWidth(lead);
	const parts = wrapTextWithAnsi(styledBody, Math.max(1, contentWidth - leadWidth));
	const rows = parts.length ? parts : [styledBody];
	if (!leadWidth) return rows;
	const prefix = theme.fg("muted", lead);
	return rows.map((row) => prefix + row);
}

/** True when body needs truncation at the given line limit (source lines or wrapped rows). */
function bodyExceedsLineLimit(
	body: string,
	limit: number,
	contentWidth: number,
	asInput: boolean,
	theme: any,
	bodyColor = "toolOutput",
	/** Fetch highlighted line for code block rows so limit checks match rendering. */
	codeLine?: (sourceIndex: number) => string | undefined,
): boolean {
	const raw = body.replace(/\t/g, "   ").replace(/\n+$/, "");
	if (!raw.trim()) return false;
	const sourceLines = raw.split("\n");
	if (sourceLines.length > limit) return true;
	let total = 0;
	for (const [index, source] of sourceLines.entries()) {
		const parts = asInput
			? wrapInputLine(source, contentWidth, theme, codeLine?.(index))
			: wrapTextWithAnsi(theme.fg(bodyColor, source), contentWidth);
		total += Math.max(1, parts.length);
		if (total > limit) return true;
	}
	return false;
}

export type InputCodeBlock = {
	startLine: number;
	language: string;
	code: string;
	standalone: boolean;
};

export type ToolInputBody = { text: string; codeBlock?: InputCodeBlock };

/** Highlightable input parameters by field name: `code` in codemode / mcpscript is JS. */
const INPUT_CODE_LANGUAGES: Record<string, string> = { code: "javascript" };

/** Pretty-print tool call args for the expanded Input section. */
export function formatToolInputBody(args: unknown, maxChars = 8_000): ToolInputBody {
	if (args === undefined || args === null) return { text: "" };
	if (typeof args !== "object") {
		const text = sanitizeToolResultText(String(args));
		return { text: text.length > maxChars ? `${text.slice(0, maxChars)}…` : text };
	}
	if (Array.isArray(args)) {
		try {
			const json = JSON.stringify(args, null, 2);
			return { text: json.length > maxChars ? `${json.slice(0, maxChars)}…` : json };
		} catch {
			return { text: sanitizeToolResultText(String(args)) };
		}
	}

	const entries = Object.entries(args as Record<string, unknown>).filter(
		([, value]) => value !== undefined,
	);
	if (entries.length === 0) return { text: "" };

	// Stable, human-first field order for common tools.
	const preferred = [
		"path",
		"file_path",
		"command",
		"query",
		"pattern",
		"url",
		"name",
		"message",
		"content",
		"old_string",
		"new_string",
	];
	entries.sort(([left], [right]) => {
		const li = preferred.indexOf(left);
		const ri = preferred.indexOf(right);
		if (li === -1 && ri === -1) return left.localeCompare(right);
		if (li === -1) return 1;
		if (ri === -1) return -1;
		return li - ri;
	});

	const lines: string[] = [];
	let codeBlock: InputCodeBlock | undefined;
	for (const [rawKey, value] of entries) {
		const key = sanitizeToolResultText(rawKey);
		if (typeof value === "string") {
			const safeValue = sanitizeToolResultText(value);
			if (safeValue.includes("\n")) {
				const expanded = safeValue.replace(/\t/g, "   ");
				const language = INPUT_CODE_LANGUAGES[key];
				// When `code` is the only field (codemode, etc.), the whole Input is the script and `code:` is noise
				const standaloneCode = Boolean(language) && entries.length === 1;
				if (!standaloneCode) lines.push(`${key}:`);
				if (language) {
					// `wrapInputLine` handles indentation; feed only indent-stripped body to highlighter
					codeBlock = {
						startLine: lines.length,
						language,
						code: expanded
							.split("\n")
							.map((line) => line.replace(/^[ \t]*/, ""))
							.join("\n"),
						standalone: standaloneCode,
					};
				}
				for (const line of expanded.split("\n")) {
					lines.push(`  ${line}`);
				}
			} else {
				lines.push(`${key}: ${safeValue}`);
			}
			continue;
		}
		if (typeof value === "number" || typeof value === "boolean" || value === null) {
			lines.push(`${key}: ${String(value)}`);
			continue;
		}
		try {
			const json = JSON.stringify(value, null, 2);
			if (json.includes("\n")) {
				lines.push(`${key}:`);
				for (const line of json.split("\n")) lines.push(`  ${line}`);
			} else {
				lines.push(`${key}: ${json}`);
			}
		} catch {
			lines.push(`${key}: [unserializable]`);
		}
	}
	const text = lines.join("\n");
	// Line numbers no longer align with highlighted rows after truncation; fall back to plain text
	if (text.length > maxChars) return { text: `${text.slice(0, maxChars)}…` };
	return codeBlock ? { text, codeBlock } : { text };
}

export function formatToolInputArgs(args: unknown, maxChars = 8_000): string {
	return formatToolInputBody(args, maxChars).text;
}

function hasExpandableResult(text: string): boolean {
	return (
		text
			.trim()
			.split("\n")
			.filter((line) => line.trim().length > 0).length > 1
	);
}

export function hasExpandableDetail(outputText: string, args: unknown): boolean {
	if (hasExpandableResult(outputText)) return true;
	return formatToolInputArgs(args).trim().length > 0;
}

export function renderExpandedToolResult(
	body: string,
	theme: any,
	isError: boolean,
	lastComponent?: unknown,
	args?: unknown,
	context?: any,
	/** Flush-left rendering: outer Box(1,1) supplies leading space for tree rails. */
	flushLeft = false,
): ExpandedToolIoView | ExpandedToolResultText | Text {
	const { text: inputBody, codeBlock } = formatToolInputBody(args);
	const outputBody = body;
	const maxOutputLines = expandedLineLimit(config.expandedOutputMaxLines, context);
	const maxInputLines = expandedLineLimit(config.expandedInputMaxLines, context);

	// Prefer structured Input/Output when we have args or non-empty output.
	if (inputBody.trim() || outputBody.trim()) {
		let view: ExpandedToolIoView;
		if (isExpandedToolIoView(lastComponent)) {
			lastComponent.setContent(
				inputBody,
				outputBody,
				isError,
				maxOutputLines,
				maxInputLines,
				flushLeft,
			);
			view = lastComponent;
		} else {
			view = new ExpandedToolIoView(
				theme,
				inputBody,
				outputBody,
				isError,
				maxOutputLines,
				maxInputLines,
				flushLeft,
			);
		}
		view.setInputCode(codeBlock);
		if (context) rememberIoView(context, view);
		return view;
	}

	if (context?.state) context.state.ccstyleIoView = undefined;
	const color = isError ? "error" : "muted";
	return new Text(theme.fg(color, renderCollapsedToolResult("Done")), 0, 0);
}

const toolViewMarker = (id: number, section: ToolIoSection) =>
	`_cc:v${id}:${section === "input" ? "i" : "o"}`;

/** Per-frame ExpandedToolIoView ids for unambiguous show-more hit testing. */
export type IoViewFrameState = {
	viewIds: Map<ExpandedToolIoView, number>;
	idToView: Map<number, ExpandedToolIoView>;
	nextId: number;
};
let activeIoViewFrame: IoViewFrameState | null = null;

function frameViewId(view: ExpandedToolIoView): number | null {
	if (!activeIoViewFrame) return null;
	let id = activeIoViewFrame.viewIds.get(view);
	if (id === undefined) {
		id = activeIoViewFrame.nextId++;
		activeIoViewFrame.viewIds.set(view, id);
		activeIoViewFrame.idToView.set(id, view);
	}
	return id;
}

/** cachedLines stay clean; only the returned paint copy carries show-more view markers. */
function withIoViewMarkers(view: ExpandedToolIoView, lines: string[]): string[] {
	const id = frameViewId(view);
	if (id === null) return lines;
	// Mark by exact header row from render — never scan body text for Input/Output labels.
	const marked = lines.slice();
	for (const { section, line } of view.showMoreHeaderLineIndexes()) {
		if (line < 0 || line >= marked.length) continue;
		marked[line] = `${marked[line]}${toolViewMarker(id, section)}`;
	}
	return marked;
}
const ioViewInvalidators = new WeakMap<ExpandedToolIoView, () => void>();
function rememberIoView(context: any, view: ExpandedToolIoView): void {
	if (!context || typeof context !== "object") return;
	if (typeof context.invalidate === "function") {
		ioViewInvalidators.set(view, () => context.invalidate());
	}
	if (!context.state || typeof context.state !== "object") context.state = {};
	context.state.ccstyleIoView = view;
}

/** Refresh previous/next view after hover state changes (`context.invalidate` cached in `ioViewInvalidators`). */
export function invalidateIoView(view: ExpandedToolIoView): void {
	ioViewInvalidators.get(view)?.();
}

/** Read/write the active frame's IoView id map during mouse frame rendering (used by mouse-interaction `doRender` wrapper). */
export function getActiveIoViewFrame(): IoViewFrameState | null {
	return activeIoViewFrame;
}

export function setActiveIoViewFrame(frame: IoViewFrameState | null): void {
	activeIoViewFrame = frame;
}
