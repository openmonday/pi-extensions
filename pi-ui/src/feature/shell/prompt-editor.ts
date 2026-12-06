/**
 * Input box `❯` prompt prefix (issue #68).
 *
 * Implemented as a render wrapper around the editor factory: preserves existing wrappers
 * such as pi-paster's custom editor and working-row's embedded-status toggle, only prepending
 * the prefix to the first rendered content line.
 * This ensures image-paster / working-row / this extension's factory chain don't overwrite each other.
 *
 * `inputTextIndent()` returns the starting column of input text so the footer can align its left baseline:
 * prefix on = editorPaddingX + 2, prefix off = editorPaddingX.
 */
import { CustomEditor, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { config } from "../../config/config.ts";
import { prefixEditorPromptLine } from "../../renderer/user-message.ts";
import { setInjectedKeybindings } from "../../utils/keybindings.ts";

/** `❯ ` is fixed at 2 columns: glyph + trailing space. */
const PROMPT_COLS = 2;

/** Marks editor instances already decorated so outer wrappers do not render the prefix twice. */
const DECORATED = Symbol.for("pi-claude-code:prompt-editor-decorated");
/** Records the wrapped inner editor factory so other extensions can verify their factory is still active in the chain. */
const WRAPPED_EDITOR_FACTORY = Symbol.for("pi:wrapped-editor-factory");

/** Most recent `editorPaddingX` read during `render`; 0 before first render. */
let userPaddingX = 0;

/** Starting column of input text, used by the footer for alignment. */
export function inputTextIndent(): number {
	return config.enableEditorPrefix ? userPaddingX + PROMPT_COLS : userPaddingX;
}

type EditorFactory = Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0];

type DecoratedEditor = {
	render: (width: number) => string[];
	getPaddingX?: () => number;
};

/** Adds the prefix to a single editor instance's render output without altering input or paste behavior. */
function decorateEditor<T>(editor: T): T {
	if (
		!editor ||
		typeof editor !== "object" ||
		typeof (editor as unknown as DecoratedEditor).render !== "function"
	) {
		return editor;
	}
	const target = editor as unknown as DecoratedEditor;
	if ((editor as Record<symbol, unknown>)[DECORATED]) return editor;
	const originalRender = target.render.bind(target);
	target.render = (width: number): string[] => {
		const lines = originalRender(width);
		if (!Array.isArray(lines) || lines.length < 3 || width < 2) return lines;
		try {
			const paddingX = target.getPaddingX?.() ?? 0;
			userPaddingX = paddingX;
			lines[1] = prefixEditorPromptLine(lines[1] ?? "", paddingX, width);
		} catch {
			// Fall back to the original line if decoration fails.
		}
		return lines;
	};
	try {
		(editor as Record<symbol, unknown>)[DECORATED] = true;
	} catch {
		// Non-extensible object: skip tagging; rendering decoration still takes effect.
	}
	return editor;
}

/** Whether this extension currently holds the slot, and the prior factory to restore. */
let active = false;
let previousEditorFactory: EditorFactory | undefined;
let activeFactory: EditorFactory | undefined;

/**
 * Each install creates an independent factory bound to the layer it wraps, preventing
 * `previousEditorFactory` from being overwritten with an outer wrapper on reinstall (`F -> wrapper -> F`).
 */
function createPromptEditorFactory(base: EditorFactory | undefined): EditorFactory {
	const factory: EditorFactory = (tui, theme, keybindings) => {
		// Pi injects the user's KeybindingsManager here; reuse it as the keybinding hint source across the extension.
		setInjectedKeybindings(keybindings);
		const editor = base
			? base(tui, theme, keybindings)
			: new CustomEditor(tui, theme, keybindings, { embedWorkingStatus: false });
		return decorateEditor(editor);
	};
	if (base) {
		(factory as unknown as Record<symbol, unknown>)[WRAPPED_EDITOR_FACTORY] = base;
	}
	return factory;
}

/**
 * Releases the slot held by this extension; no-op if never occupied.
 *
 * Another extension may have wrapped the outer layer (e.g. `pi-inline-skills` wraps the current factory);
 * in that case we cannot unwrap only the inner layer, so we restore the pre-install factory directly.
 * Outer extensions will re-wrap on the next terminal input without reviving our prefix.
 *
 * Exception: if Pi already reset the slot (`/new` or `/reload` runs `resetExtensionUI`, setting it to `undefined`),
 * we are no longer in the slot and writing back would clobber Pi's reset; just clear local state.
 * Pass `force` when the user explicitly toggles the setting: since Pi 1.5 queues editor replacement while a dialog is
 * open until close, `getEditorComponent()` still returns the old factory in the meantime and cannot indicate slot state.
 */
function releasePromptEditor(ctx: ExtensionContext, force = false): void {
	if (!active) return;
	const previous = previousEditorFactory;
	const current = ctx.ui.getEditorComponent?.();
	active = false;
	previousEditorFactory = undefined;
	activeFactory = undefined;
	if (!force && current === undefined) return;
	if (!force && current === previous) return;
	ctx.ui.setEditorComponent(previous);
}

/**
 * Applies the editor prompt prefix; when `enableEditorPrefix` is false, only removes the layer installed by this extension.
 *
 * Safe to call while a panel is open: since Pi 1.5.0, `setEditorComponent` no longer kicks active dialogs
 * out of the render tree—the new editor appears after the dialog closes (issue #11431); on earlier versions
 * `ctx.ui.custom()`'s Promise would never settle and could only be called after closing the panel.
 *
 * Returns early if the slot already holds this extension's editor: reinstalling would recreate the instance,
 * losing undo stack/history state and disrupting outer wrappers installed by other extensions.
 */
export function applyPromptEditor(ctx: ExtensionContext, options?: { force?: boolean }): void {
	if (!ctx?.hasUI || typeof ctx.ui?.setEditorComponent !== "function") return;
	if (!config.enableEditorPrefix) {
		releasePromptEditor(ctx, options?.force);
		return;
	}
	const current = ctx.ui.getEditorComponent?.();
	if (activeFactory && current === activeFactory) return;
	try {
		// Pi's slot is a direct replacement without a stack; remember the prior occupant so we can restore it.
		previousEditorFactory = current;
		activeFactory = createPromptEditorFactory(current);
		active = true;
		ctx.ui.setEditorComponent(activeFactory);
	} catch (err) {
		ctx.ui.notify(
			`prompt editor error: ${err instanceof Error ? err.message : String(err)}`,
			"error",
		);
	}
}

/** Restores the editor active before this extension took the slot; no-op if not currently occupying it. */
export function clearPromptEditor(ctx: ExtensionContext, options?: { force?: boolean }): void {
	if (!ctx?.hasUI || typeof ctx.ui?.setEditorComponent !== "function") return;
	releasePromptEditor(ctx, options?.force);
}
