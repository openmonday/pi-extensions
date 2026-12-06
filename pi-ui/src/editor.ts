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
} from "@earendil-works/pi-coding-agent";
import type { EditorComponent, EditorTheme, TUI } from "@earendil-works/pi-tui";

/** `❯ ` is two columns: glyph plus space. */
export const PROMPT_PREFIX = "❯ ";
export const PROMPT_COLUMNS = 2;

/** Marker other extensions use to find the factory this one wrapped. */
const WRAPPED_EDITOR_FACTORY = Symbol.for("pi:wrapped-editor-factory");

export type EditorFactory = (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => EditorComponent;

/** Split a rendered row into its leading padding run and the rest (padding may hold ANSI codes). */
function splitPadding(line: string): { padding: string; rest: string } {
	let index = 0;
	while (index < line.length) {
		const char = line[index];
		if (char === " ") {
			index += 1;
			continue;
		}
		// CSI / OSC escape runs are zero width; treat them as padding so the prefix lands after them.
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
				index = cursor;
				continue;
			}
			if (next === "]") {
				let cursor = index + 2;
				while (cursor < line.length && line.charCodeAt(cursor) !== 7) cursor += 1;
				index = Math.min(line.length, cursor + 1);
				continue;
			}
		}
		break;
	}
	return { padding: line.slice(0, index), rest: line.slice(index) };
}

/**
 * First content row: `❯ ` sits in the editor's own left padding (dropping one padding column so
 * the text column does not shift), the row's text follows at the usual column.
 */
export function prefixPromptLine(line: string): string {
	const { padding, rest } = splitPadding(line);
	if (!rest.trim()) return line;
	// The prefix replaces the first padding column pair; keep the remaining padding intact.
	const head = padding.length > 0 ? padding.slice(0, Math.max(0, padding.length - PROMPT_COLUMNS)) : "";
	return `${head}${PROMPT_PREFIX}${rest}`;
}

/** Wrapped rows hang two columns under the prompt text. */
export function indentContinuationLine(line: string): string {
	const { padding, rest } = splitPadding(line);
	if (!rest.trim()) return line;
	const head = padding.length > 0 ? padding.slice(0, Math.max(0, padding.length - PROMPT_COLUMNS)) : "";
	return `${head}${" ".repeat(PROMPT_COLUMNS)}${rest}`;
}

/**
 * Pi pastes clipboard images as a temp file (`/var/folders/…/pi-clipboard-<uuid>.png`). The path
 * is noise in the prompt: it is long, it wraps, and it says nothing a user needs. Collapse it to
 * `[image]` for display only — the editor keeps the real path, so submission is unaffected.
 */
const CLIPBOARD_IMAGE = /\S*\/pi-clipboard-[0-9a-f-]{8,}\.(png|jpe?g|gif|webp|bmp)/gi;

export function compactClipboardPaths(text: string): string {
	return text.replace(CLIPBOARD_IMAGE, "[image]");
}

/** Marker so a wrapped editor is decorated exactly once. */
const DECORATED = Symbol.for("pi-ui:prompt-editor-decorated");

type RenderableEditor = EditorComponent & { [DECORATED]?: boolean };

/**
 * Add the prefix to one editor instance's output. Rows are `border, content…, border`; blank rows
 * (a trailing empty line, an image row) are left alone.
 */
export function decorateEditor<T extends EditorComponent>(editor: T, enabled = true): T {
	const target = editor as RenderableEditor;
	if (!enabled || target[DECORATED] || typeof target.render !== "function") return editor;

	const original = target.render.bind(target);
	target.render = (width: number): string[] => {
		const lines = [...original(width)];
		if (width < PROMPT_COLUMNS + 1 || lines.length < 3) return lines;
		try {
			const lastContent = lines.length - 2;
			for (let index = 1; index <= lastContent; index++) {
				const line = compactClipboardPaths(lines[index] ?? "");
				lines[index] = index === 1 ? prefixPromptLine(line) : indentContinuationLine(line);
			}
		} catch {
			// Decoration is cosmetic: keep the original row when anything goes wrong.
		}
		return lines;
	};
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

/** Claude Code style working indicator: a small breathing dot, or nothing when animations are off. */
export function installWorkingIndicator(ctx: ExtensionContext, animate = true): void {
	const ui = ctx?.ui;
	if (!ui) return;
	if (!animate) {
		ui.setWorkingIndicator({ frames: [ui.theme.fg("accent", "●")] });
	} else {
		ui.setWorkingIndicator({
			frames: [
				ui.theme.fg("dim", "·"),
				ui.theme.fg("muted", "•"),
				ui.theme.fg("accent", "●"),
				ui.theme.fg("muted", "•"),
			],
			intervalMs: 140,
		});
	}
	ui.setWorkingMessage("Working");
}

export { WRAPPED_EDITOR_FACTORY };
