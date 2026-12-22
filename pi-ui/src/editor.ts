/**
 * Prompt layer: `❯ ` prefix with a two column hanging indent, installed through the public
 * extension API.
 *
 * `ctx.ui.setEditorComponent()` wraps whatever editor factory is already installed and decorates
 * the returned editor instance, so extensions compose in any load order using Pi's public API.
 */

import {
	CustomEditor,
	type ExtensionContext,
	type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	type EditorComponent,
	type EditorTheme,
	type TUI,
	visibleWidth,
} from "@earendil-works/pi-tui";

/** `❯ ` is two columns: glyph plus space. */
export const PROMPT_PREFIX = "❯ ";
export const PROMPT_COLUMNS = 2;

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

const DECORATED = Symbol("pi-ui:prompt-editor-decorated");
const installedByCtx = new WeakMap<
	object,
	{ factory: EditorFactory; base: EditorFactory | undefined; active: boolean }
>();

/** Reserve the gutter before Pi lays out text, cursor, mouse targets and autocomplete. */
export function decorateEditor<T extends EditorComponent>(editor: T, enabled = true): T {
	const target = editor as EditorComponent & { [DECORATED]?: boolean; getPaddingX?: () => number };
	if (!enabled || target[DECORATED] || typeof target.render !== "function") return editor;

	const setPadding = target.setPaddingX?.bind(target);
	if (setPadding && target.getPaddingX) {
		// Pi reapplies the user's padding after the factory returns and on settings changes.
		target.setPaddingX = (padding) => setPadding(Math.max(PROMPT_COLUMNS, padding));
		target.setPaddingX(target.getPaddingX());
	}

	const original = target.render.bind(target);
	target.render = (width) => {
		const lines = original(width);
		if (width < 2 * PROMPT_COLUMNS + 1 || lines.length < 3) return lines;
		const first = lines[1]!;
		// Replace only native padding, never the draft's own leading whitespace. All
		// continuation rows already align, and the top border stays untouched.
		const gutter = Math.max(0, Math.min(target.getPaddingX?.() ?? 0, Math.floor((width - 1) / 2)) - PROMPT_COLUMNS);
		const prefixed = first.startsWith(" ".repeat(gutter + PROMPT_COLUMNS))
			? first.slice(0, gutter) + PROMPT_PREFIX + first.slice(gutter + PROMPT_COLUMNS)
			: prefixPromptLine(first);
		if (visibleWidth(prefixed) > width) return lines;
		const result = lines.slice();
		result[1] = prefixed;
		return result;
	};
	target[DECORATED] = true;
	return editor;
}

/** Factory for the wrapped editor; exported so tests can drive it directly. */
export function createEditorFactory(base: EditorFactory | undefined, enabled = true): EditorFactory {
	return (tui, theme, keybindings) => {
		const editor = base
			? base(tui, theme, keybindings)
			: new CustomEditor(tui, theme, keybindings as never, { embedWorkingStatus: true });
		return decorateEditor(editor as EditorComponent, enabled) as EditorComponent;
	};
}

export function installPromptEditor(ctx: ExtensionContext, enabled = true): void {
	if (!enabled || !ctx?.hasUI || typeof ctx.ui?.setEditorComponent !== "function") return;
	const existing = installedByCtx.get(ctx.ui);
	const current = ctx.ui.getEditorComponent?.() as EditorFactory | undefined;
	if (existing?.active && current === existing.factory) return;
	const record = { factory: undefined as unknown as EditorFactory, base: current, active: true };
	record.factory = (tui, theme, keybindings) => {
		const editor = record.base
			? record.base(tui, theme, keybindings)
			: new CustomEditor(tui, theme, keybindings as never, { embedWorkingStatus: true });
		return record.active ? (decorateEditor(editor as EditorComponent, true) as EditorComponent) : editor;
	};
	installedByCtx.set(ctx.ui, record);
	ctx.ui.setEditorComponent(record.factory);
}

/** Revoke this wrapper and restore the previous factory if still outermost. */
export function removePromptEditor(ctx: ExtensionContext): void {
	if (!ctx?.hasUI || typeof ctx.ui?.setEditorComponent !== "function") return;
	const existing = installedByCtx.get(ctx.ui);
	if (!existing) return;
	existing.active = false;
	installedByCtx.delete(ctx.ui);
	const current = ctx.ui.getEditorComponent?.() as EditorFactory | undefined;
	if (current === existing.factory) ctx.ui.setEditorComponent(existing.base);
}
