import { Loader, getKeybindings, matchesKey, truncateToWidth, visibleWidth, type EditorComponent, type EditorTheme, type TUI } from "@earendil-works/pi-tui";
import { type ExtensionUIContext } from "@earendil-works/pi-coding-agent";

export type TransEditorFactory = NonNullable<Parameters<ExtensionUIContext["setEditorComponent"]>[0]>;

export interface TranslationEditorHandle {
  interceptSubmit?: (draft: string) => boolean;
  interceptEscape?: () => boolean;
  setTranslation(message?: string): void;
  getExpandedText(): string;
  setText(text: string): void;
  onSubmit?: (text: string) => unknown;
  dispose(): void;
}

// Mirrors pi's embedded Working indicator: a Loader rendered inside the
// editor's top border instead of a separate widget row.
class TranslationIndicator extends Loader {
  constructor(tui: TUI, color: (text: string) => string) {
    super(tui, color, color, "", undefined);
    this.stop();
  }

  setStatus(message?: string) {
    this.setMessage(message ?? "");
    if (message) this.start();
    else this.stop();
  }

  renderInBorder(width: number) {
    const line = super.render(width + 2)[1] ?? "";
    return truncateToWidth(line.startsWith(" ") ? line.slice(1).trimEnd() : line.trimEnd(), width, "");
  }

  renderSpinnerInBorder(width: number) {
    return truncateToWidth(this.getRenderedIndicator(), width, "");
  }

  dispose() {
    this.stop();
  }
}

type DecoratableEditor = EditorComponent & {
  handleInput?: (data: string) => void;
  disableSubmit?: boolean;
  isShowingAutocomplete?: () => boolean;
  getExpandedText?: () => string;
  getText?: () => string;
  setText?: (text: string) => void;
  getCursor?: () => { line: number; col: number };
  getLines?: () => string[];
  borderColor?: (text: string) => string;
  renderTopBorder?: (width: number, hiddenLineCount: number) => string;
  onSubmit?: (text: string) => unknown;
  dispose?: () => void;
};

function insertsNewLine(data: string, kb: ReturnType<typeof getKeybindings>): boolean {
  return kb.matches(data, "tui.input.newLine") ||
    (data.charCodeAt(0) === 10 && data.length > 1) ||
    data === "\x1b\r" ||
    data === "\x1b[13;2~" ||
    (data.length > 1 && data.includes("\x1b") && data.includes("\r")) ||
    data === "\n";
}

function backslashNewline(editor: DecoratableEditor, data: string, kb: ReturnType<typeof getKeybindings>): boolean {
  if (!matchesKey(data, "enter")) return false;
  const keys = kb.getKeys("tui.input.submit");
  if (!keys.includes("shift+enter") && !keys.includes("shift+return")) return false;
  const cursor = editor.getCursor?.();
  if (!cursor || cursor.col <= 0) return false;
  return (editor.getLines?.()[cursor.line] ?? "")[cursor.col - 1] === "\\";
}

function claimsSubmit(editor: DecoratableEditor, data: string): boolean {
  if (editor.disableSubmit || editor.isShowingAutocomplete?.()) return false;
  const kb = getKeybindings();
  if (insertsNewLine(data, kb)) return false;
  if (!kb.matches(data, "tui.input.submit")) return false;
  if (backslashNewline(editor, data, kb)) return false;
  const text = editor.getExpandedText?.() ?? editor.getText?.() ?? "";
  return text.trim().length > 0;
}

/**
 * Decorate any editor instance with translation top-border status and Enter/Esc interception,
 * composing cleanly with other editor wrappers in any load order via Pi's public API.
 */
export function attachTranslationEditor(
  editor: EditorComponent,
  tui: TUI,
  theme: EditorTheme,
): TranslationEditorHandle {
  const target = editor as DecoratableEditor;
  const borderColor = (text: string) =>
    typeof target.borderColor === "function"
      ? target.borderColor(text)
      : typeof theme?.borderColor === "function"
        ? theme.borderColor(text)
        : text;
  const indicator = new TranslationIndicator(tui, borderColor);
  let translation: string | undefined;
  let active = true;

  const handle: TranslationEditorHandle = {
    getExpandedText: () => (active ? (target.getExpandedText?.() ?? target.getText?.() ?? "") : ""),
    setText: (text: string) => {
      if (active) target.setText?.(text);
    },
    get onSubmit() {
      return active ? target.onSubmit : undefined;
    },
    set onSubmit(fn) {
      if (active) target.onSubmit = fn;
    },
    setTranslation(message?: string) {
      if (!active || message === translation) return;
      translation = message;
      indicator.setStatus(message);
    },
    dispose() {
      if (!active) return;
      active = false;
      translation = undefined;
      handle.interceptSubmit = undefined;
      handle.interceptEscape = undefined;
      indicator.dispose();
    },
  };

  if (typeof target.handleInput === "function") {
    const originalInput = target.handleInput.bind(target);
    target.handleInput = (data: string) => {
      if (active) {
        if (handle.interceptEscape && matchesKey(data, "escape") && !target.isShowingAutocomplete?.() && handle.interceptEscape()) return;
        if (handle.interceptSubmit && claimsSubmit(target, data) && handle.interceptSubmit(handle.getExpandedText())) return;
      }
      originalInput(data);
    };
  }

  if (typeof target.renderTopBorder === "function") {
    const originalTopBorder = target.renderTopBorder.bind(target);
    target.renderTopBorder = (width: number, hiddenLineCount: number) => {
      if (!active || !translation) return originalTopBorder(width, hiddenLineCount);
      let status = indicator.renderInBorder(Math.max(1, width - 5));
      let statusWidth = visibleWidth(status);
      if (statusWidth === 0) return originalTopBorder(width, hiddenLineCount);
      const overflowLabel = hiddenLineCount > 0 ? ` ↑ ${hiddenLineCount} more ` : undefined;
      const overflowLabelWidth = overflowLabel ? visibleWidth(overflowLabel) : 0;
      const overflowStart = Math.floor((width - overflowLabelWidth) / 2);
      const canFitOverflow = () => overflowLabel !== undefined && overflowLabelWidth + 2 <= width && overflowStart - (3 + statusWidth + 1) >= 1;
      if (overflowLabel && !canFitOverflow()) {
        status = indicator.renderSpinnerInBorder(width);
        statusWidth = visibleWidth(status);
      }
      if (canFitOverflow()) {
        const leftBlockWidth = 3 + statusWidth + 1;
        return (borderColor("── ") +
          status +
          borderColor(` ${"─".repeat(overflowStart - leftBlockWidth)}${overflowLabel}${"─".repeat(width - overflowStart - overflowLabelWidth)}`));
      }
      if (width >= statusWidth + 5) {
        return borderColor("── ") + status + borderColor(` ${"─".repeat(width - statusWidth - 4)}`);
      }
      status = indicator.renderSpinnerInBorder(width);
      statusWidth = visibleWidth(status);
      const prefixWidth = Math.min(3, Math.max(0, width - statusWidth));
      return (borderColor("─".repeat(prefixWidth)) +
        status +
        borderColor("─".repeat(Math.max(0, width - prefixWidth - statusWidth))));
    };
  }

  const originalDispose = target.dispose?.bind(target);
  target.dispose = () => {
    handle.dispose();
    originalDispose?.();
  };

  return handle;
}
