import { CustomEditor, type ExtensionAPI, VERSION } from "@earendil-works/pi-coding-agent";
import type { EditorComponent, EditorTheme, TUI } from "@earendil-works/pi-tui";

/** Editor factory signature (matches Pi's EditorFactory; not exported from package index, defined locally). */
type EditorFactory = (tui: TUI, theme: EditorTheme, keybindings: unknown) => EditorComponent;

/**
 * Pi 0.85 moved the streaming working spinner into the editor top border
 * (`embedWorkingStatus`), while retry/compaction rows remain standalone lines above the editor.
 * This extension keeps the 0.84 Claude Code style where the spinner and retry share a standalone row,
 * so we disable embedding here to fall back to the standalone row.
 *
 * Approach: wrap the editor factory and set `embedWorkingStatus = false` on the created instance.
 * Once Pi's `isWorkingStatusEditor` check fails, it automatically uses the standalone `statusContainer`
 * row (same container as retry) without touching Pi internal classes.
 * Takes effect only on Pi >= 0.85 at runtime; 0.84 lacks this field and is left untouched.
 * Order-independent in the factory chain (only flips one boolean) and coexists with other editor wrappers.
 */

/** Marks wrapped factories so repeated `session_start` triggers stay idempotent. */
const WORKING_ROW_FACTORY = Symbol.for("pi-claude-code:working-row-factory");
const WRAPPED_EDITOR_FACTORY = Symbol.for("pi:wrapped-editor-factory");

/** Parses version string to detect Pi builds with embedded working row (>= 0.85). Exported for tests. */
export function piSupportsEmbeddedWorking(version = VERSION): boolean {
	const match = /^(\d+)\.(\d+)/.exec(version ?? "");
	if (!match) return false;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
	return major > 0 || minor >= 85;
}

/** Disables embedding on a single editor instance; non-CustomEditor instances have no embedding anyway. */
function disableEmbeddedWorking<T>(editor: T): T {
	if (editor && typeof editor === "object" && "embedWorkingStatus" in editor) {
		try {
			(editor as Record<string, unknown>).embedWorkingStatus = false;
		} catch {
			/* Read-only property in some builds; safe to ignore. */
		}
	}
	return editor;
}

/** Registers the `session_start` hook to wrap the editor factory and disable embedding. Exported for tests. */
export function installWorkingRow(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		const ui = (
			ctx as unknown as {
				ui?: {
					setEditorComponent?: (factory: EditorFactory | undefined) => void;
					getEditorComponent?: () => EditorFactory | undefined;
				};
			}
		)?.ui;
		if (
			!ctx.hasUI ||
			!ui ||
			typeof ui.setEditorComponent !== "function" ||
			typeof ui.getEditorComponent !== "function"
		) {
			return;
		}
		const current = ui.getEditorComponent();
		if (current && (current as unknown as Record<symbol, unknown>)[WORKING_ROW_FACTORY]) {
			return;
		}
		const previous: EditorFactory | undefined = current ?? undefined;
		const factory = ((tui, theme, keybindings) => {
			const editor = previous
				? previous(tui, theme, keybindings)
				: new CustomEditor(
						tui,
						theme,
						keybindings as unknown as ConstructorParameters<typeof CustomEditor>[2],
					);
			return disableEmbeddedWorking(editor);
		}) as EditorFactory;
		(factory as unknown as Record<symbol, unknown>)[WORKING_ROW_FACTORY] = true;
		if (previous) {
			(factory as unknown as Record<symbol, unknown>)[WRAPPED_EDITOR_FACTORY] = previous;
		}
		ui.setEditorComponent(factory);
	});
}

export default function (pi: ExtensionAPI): void {
	// Pi 0.84 and earlier have no embedding logic; nothing to do (`VERSION` is runtime Pi version).
	if (!piSupportsEmbeddedWorking()) return;
	installWorkingRow(pi);
}
