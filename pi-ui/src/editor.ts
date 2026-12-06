/**
 * Prompt layer: `❯ ` prefix with a two column hanging indent, and the Claude Code style
 * working indicator, both installed through public extension APIs.
 *
 * - `ctx.ui.setEditorComponent()` wraps whatever editor is already installed (pi-trans and
 *   friends), so the factory chain keeps working. The wrapper is tagged with
 *   `Symbol.for("pi:wrapped-editor-factory")` so other extensions can walk the chain.
 * - `ctx.ui.setWorkingIndicator()` / `setWorkingMessage()` drive the streaming state; no custom
 *   spinner renderer, no token smoothing, no rate statistics.
 */

import {
	CustomEditor,
	type ExtensionContext,
	type KeybindingsManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	type Color,
	type EditorComponent,
	type EditorTheme,
	type TUI,
	type TuiMouseEvent,
	mixColors,
	rgbColor,
} from "@earendil-works/pi-tui";

/** `❯ ` is two columns: glyph plus space. */
export const PROMPT_PREFIX = "❯ ";
export const PROMPT_COLUMNS = 2;

/** Marker other extensions use to find the factory this one wrapped. */
const WRAPPED_EDITOR_FACTORY = Symbol.for("pi:wrapped-editor-factory");

export type EditorFactory = (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => EditorComponent;

type LeadingToken = { kind: "space" } | { kind: "ansi"; value: string };

/**
 * Scan leading plain spaces and CSI/OSC escape sequences without ever entering APC cursor markers
 * (`\x1b_pi:…`) or visible text. Keeping ANSI runs as whole tokens guarantees we never slice an
 * escape sequence in half when replacing leading padding with the prompt prefix.
 */
function splitLeading(line: string): { tokens: LeadingToken[]; rest: string } {
	const tokens: LeadingToken[] = [];
	let index = 0;
	while (index < line.length) {
		const char = line[index];
		if (char === " ") {
			tokens.push({ kind: "space" });
			index += 1;
			continue;
		}
		if (char === "\u001b") {
			const next = line[index + 1];
			if (next === "[") {
				let cursor = index + 2;
				while (cursor < line.length) {
					const code = line.charCodeAt(cursor);
					if (code >= 0x40 && code <= 0x7e) {
						cursor += 1;
						break;
					}
					cursor += 1;
				}
				tokens.push({ kind: "ansi", value: line.slice(index, cursor) });
				index = cursor;
				continue;
			}
			if (next === "]") {
				let cursor = index + 2;
				while (cursor < line.length) {
					if (line.charCodeAt(cursor) === 7) {
						cursor += 1;
						break;
					}
					if (line[cursor] === "\u001b" && line[cursor + 1] === "\\") {
						cursor += 2;
						break;
					}
					cursor += 1;
				}
				tokens.push({ kind: "ansi", value: line.slice(index, cursor) });
				index = cursor;
				continue;
			}
		}
		break;
	}
	return { tokens, rest: line.slice(index) };
}

/** Trim at most `count` plain trailing spaces so prepending a prefix does not widen the row. */
function trimTrailingSpaces(text: string, count: number): string {
	let end = text.length;
	let remaining = count;
	while (remaining > 0 && end > 0 && text[end - 1] === " ") {
		end -= 1;
		remaining -= 1;
	}
	return end === text.length ? text : text.slice(0, end);
}

/**
 * Replace up to `PROMPT_COLUMNS` leading spaces with `prefix` while preserving every leading
 * ANSI escape sequence intact. If fewer than `PROMPT_COLUMNS` leading spaces were available, trim
 * the excess from trailing padding so the visible row width stays within bounds.
 */
function applyLinePrefix(line: string, prefix: string): string {
	const { tokens, rest } = splitLeading(line);
	if (!rest.trim()) return line;
	let toRemove = PROMPT_COLUMNS;
	const kept: LeadingToken[] = [];
	// Remove spaces from the right of the leading padding so any outer padding stays on the left.
	for (let i = tokens.length - 1; i >= 0; i--) {
		const token = tokens[i]!;
		if (token.kind === "space" && toRemove > 0) {
			toRemove -= 1;
			continue;
		}
		kept.push(token);
	}
	kept.reverse();
	const head = kept.map((token) => (token.kind === "space" ? " " : token.value)).join("");
	const body = toRemove > 0 ? trimTrailingSpaces(rest, toRemove) : rest;
	return `${head}${prefix}${body}`;
}

/**
 * First content row: `❯ ` sits in the editor's own left padding (dropping two padding columns so
 * the text column does not shift), the row's text follows at the usual column.
 */
export function prefixPromptLine(line: string): string {
	return applyLinePrefix(line, PROMPT_PREFIX);
}

/** Wrapped rows hang two columns under the prompt text. */
export function indentContinuationLine(line: string): string {
	return applyLinePrefix(line, " ".repeat(PROMPT_COLUMNS));
}

const ANSI_ESCAPE = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|][^\u0007\u001b]*(?:\u0007|\u001b\\)|_[^\u0007\u001b]*(?:\u0007|\u001b\\))/g;

/** Strip terminal escape sequences to inspect structural border rows. */
function stripEscapes(text: string): string {
	return text.replace(ANSI_ESCAPE, "");
}

/**
 * True when `line` is the editor's bottom horizontal rule (plain rule, scroll indicator rule, or
 * box-drawn bottom border). Autocomplete rows rendered by Pi's `Editor` sit *below* this row.
 */
function isBottomBorder(line: string, width: number): boolean {
	const plain = stripEscapes(line);
	if (plain.length === width && /^─+$/.test(plain)) return true;
	if (/^─+\s+↓\s+\d+\s+more\s*─*$/.test(plain) || /^─── ↓ \d+ more/.test(plain)) return true;
	if (/^[╰└]─+[╯┘]$/.test(plain)) return true;
	return false;
}

/**
 * Locate the last editor content row. When Pi's autocomplete popup is visible (e.g. `/` commands),
 * `Editor.render()` appends the suggestion rows *after* the bottom border, so we must stop before
 * the bottom border rather than decorating through `lines.length - 2`.
 */
function findLastContentIndex(
	lines: readonly string[],
	width: number,
	showingAutocomplete: boolean | undefined,
): number {
	if (showingAutocomplete === false) return lines.length - 2;
	for (let i = lines.length - 1; i >= 2; i--) {
		if (isBottomBorder(lines[i] ?? "", width)) return i - 1;
	}
	return lines.length - 2;
}

/** Marker so a wrapped editor is decorated exactly once. */
const DECORATED = Symbol.for("pi-ui:prompt-editor-decorated");

type RenderableEditor = EditorComponent & {
	[DECORATED]?: boolean;
	isShowingAutocomplete?: () => boolean;
	getPaddingX?: () => number;
	paddingX?: number;
	handleMouse?: (event: TuiMouseEvent) => unknown;
};

/**
 * Compute how many columns `applyLinePrefix` shifted content text to the right on content rows.
 * When the editor has `paddingX >= 2`, `❯ ` consumes two spaces of left padding and shifts nothing;
 * when `paddingX < 2`, text shifts right by `PROMPT_COLUMNS - paddingX` columns, which `handleMouse`
 * must subtract back so clicks land on the exact character under the cursor.
 */
function contentShiftColumns(editor: RenderableEditor, width: number): number {
	const rawPadding = typeof editor.getPaddingX === "function" ? editor.getPaddingX() : (editor.paddingX ?? 0);
	const maxPadding = Math.max(0, Math.floor((width - 1) / 2));
	const effectivePadding = Math.max(0, Math.min(rawPadding, maxPadding));
	return Math.max(0, PROMPT_COLUMNS - effectivePadding);
}

/**
 * Add the prefix to one editor instance's output. Rows are `border, content…, border[, autocomplete…]`;
 * borders, autocomplete rows, and blank rows (a trailing empty line, an image row) are left alone.
 * Content text itself (including pasted image file paths) is kept 1:1 with the editor buffer so
 * cursor placement and mouse clicks stay accurate.
 */
export function decorateEditor<T extends EditorComponent>(editor: T, enabled = true): T {
	const target = editor as RenderableEditor;
	if (!enabled || target[DECORATED] || typeof target.render !== "function") return editor;

	let lastContentRow = 0;
	const original = target.render.bind(target);
	target.render = (width: number): string[] => {
		const lines = [...original(width)];
		if (width < PROMPT_COLUMNS + 1 || lines.length < 3) {
			lastContentRow = 0;
			return lines;
		}
		try {
			const showingAutocomplete =
				typeof target.isShowingAutocomplete === "function" ? target.isShowingAutocomplete() : undefined;
			const lastContent = findLastContentIndex(lines, width, showingAutocomplete);
			lastContentRow = lastContent;
			for (let index = 1; index <= lastContent; index++) {
				const line = lines[index] ?? "";
				lines[index] = index === 1 ? prefixPromptLine(line) : indentContinuationLine(line);
			}
		} catch {
			// Decoration is cosmetic: keep the original row when anything goes wrong.
		}
		return lines;
	};

	if (typeof target.handleMouse === "function") {
		const originalHandleMouse = target.handleMouse.bind(target);
		target.handleMouse = (event: TuiMouseEvent) => {
			const shift = contentShiftColumns(target, event.width);
			if (shift > 0 && event.y >= 1 && event.y <= lastContentRow) {
				return originalHandleMouse({ ...event, x: Math.max(0, event.x - shift) });
			}
			return originalHandleMouse(event);
		};
	}

	try {
		target[DECORATED] = true;
	} catch {
		// Frozen editor: rendering still works, the marker just is not stored.
	}
	return editor;
}

/** Factory for the wrapped editor; exported so tests can drive it directly. */
export function createEditorFactory(base: EditorFactory | undefined, enabled = true): EditorFactory {
	const factory: EditorFactory = (tui, theme, keybindings) => {
		const editor = base
			? base(tui, theme, keybindings)
			: new CustomEditor(tui, theme, keybindings as never, { embedWorkingStatus: true });
		return decorateEditor(editor as EditorComponent, enabled) as EditorComponent;
	};
	(factory as unknown as Record<symbol, unknown>)[WRAPPED_EDITOR_FACTORY] = base;
	return factory;
}

let installed: EditorFactory | undefined;
let restoreTo: EditorFactory | undefined;

/** Install (or refresh) the wrapping editor. Idempotent while the slot still holds our factory. */
export function installPromptEditor(ctx: ExtensionContext, enabled = true): void {
	if (!ctx?.hasUI || typeof ctx.ui?.setEditorComponent !== "function") return;
	const current = ctx.ui.getEditorComponent?.();
	if (installed && current === installed) return;
	// Pi's slot is a plain replacement, so remember what was there before taking it.
	restoreTo = current;
	installed = createEditorFactory(current, enabled);
	ctx.ui.setEditorComponent(installed);
}

/** Give the slot back, unless another extension has wrapped us in the meantime. */
export function removePromptEditor(ctx: ExtensionContext): void {
	if (!ctx?.hasUI || typeof ctx.ui?.setEditorComponent !== "function") return;
	if (!installed) return;
	const current = ctx.ui.getEditorComponent?.();
	installed = undefined;
	const previous = restoreTo;
	restoreTo = undefined;
	if (current === undefined) return; // Pi reset the slot itself (/reload, /new).
	ctx.ui.setEditorComponent(previous);
}

/** Claude Code's expanding star glyphs; `*` avoids missing-glyph boxes on non-macOS consoles. */
export const WORKING_STAR_GLYPHS: readonly string[] =
	process.env.TERM === "xterm-ghostty" || process.platform === "darwin"
		? ["·", "✢", "✳", "✶", "✻", "✽"]
		: ["·", "✢", "*", "✶", "✻", "✽"];

export const WORKING_STAR_INTERVAL_MS = 120;

function blendColor(a: Color, b: Color, amount: number): Color {
	const mixed = mixColors(a, b, amount, "srgb") as { r?: number; g?: number; b?: number };
	if (typeof mixed.r === "number" && typeof mixed.g === "number" && typeof mixed.b === "number") {
		return rgbColor(mixed.r, mixed.g, mixed.b);
	}
	return amount < 0.5 ? a : b;
}

/** Paint one stage (`0..5`) of the breathing star from dim pinpoint to radiant bloom. */
function styleStarStage(glyph: string, stage: number, total: number, theme: Theme): string {
	const t = total <= 1 ? 1 : stage / (total - 1);
	const colors = (theme as { colors?: Theme["colors"] }).colors;
	if (colors?.dim && colors?.accent && colors?.text && typeof theme.style === "function") {
		// Inhale from soft dim-accent toward bright accent and a subtle peak highlight toward text.
		const fg =
			t < 0.7
				? blendColor(colors.dim, colors.accent, 0.35 + (t / 0.7) * 0.65)
				: blendColor(colors.accent, colors.text, ((t - 0.7) / 0.3) * 0.28);
		return theme.style(glyph, { fg });
	}
	if (t < 0.25) return theme.fg("dim", glyph);
	if (t < 0.55) return theme.fg("muted", glyph);
	return theme.fg("accent", glyph);
}

/** Build the symmetric ping-pong frames (`· ✢ ✳ ✶ ✻ ✽ ✽ ✻ ✶ ✳ ✢ ·`) for Claude's breathing star. */
export function workingIndicatorFrames(theme: Theme, animate = true): string[] {
	const peak = WORKING_STAR_GLYPHS[WORKING_STAR_GLYPHS.length - 1]!;
	if (!animate) return [theme.fg("accent", peak)];
	const inhale = WORKING_STAR_GLYPHS.map((glyph, index) =>
		styleStarStage(glyph, index, WORKING_STAR_GLYPHS.length, theme),
	);
	return [...inhale, ...[...inhale].reverse()];
}

/** Claude Code style working indicator: breathing star (`· ✢ ✳ ✶ ✻ ✽`), or static `✽` when animations are off. */
export function installWorkingIndicator(ctx: ExtensionContext, animate = true): void {
	const ui = ctx?.ui;
	if (!ui) return;
	const frames = workingIndicatorFrames(ui.theme, animate);
	ui.setWorkingIndicator(
		animate
			? { frames, intervalMs: WORKING_STAR_INTERVAL_MS }
			: { frames },
	);
	ui.setWorkingMessage("Working");
}

export { WRAPPED_EDITOR_FACTORY };
