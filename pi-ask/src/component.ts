import type { Theme } from "@earendil-works/pi-coding-agent";
import { Editor, type EditorTheme, type Focusable, isKeyRepeat, Key, matchesKey, type TUI, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
  advance,
  answerLabels,
  canSubmit,
  choose,
  initialState,
  isAnswered,
  isOtherRow,
  moveCursor,
  moveTab,
  type Question,
  rowCount,
  setCursor,
  setOther,
  type State,
  toggle,
} from "./state.ts";

const ENTER_GUARD_MS = 150;

export type AskResult = { cancelled: true } | { cancelled: false; state: State };

/** Interactive questionnaire: tabs per question plus a final review/submit tab. */
export class AskComponent implements Focusable {
  state: State;
  private _editing = false;
  private _focused = false;
  /** Time of the last auto-advance to another tab; an Enter right after it is dropped. */
  private advancedAt = 0;
  private editor: Editor;
  private cached?: string[];
  private tui: Pick<TUI, "requestRender">;
  private theme: Theme;
  private done: (result: AskResult) => void;

  constructor(tui: Pick<TUI, "requestRender">, theme: Theme, questions: Question[], done: (result: AskResult) => void) {
    this.tui = tui;
    this.theme = theme;
    this.done = done;
    this.state = initialState(questions);
    const editorTheme: EditorTheme = {
      borderColor: (s) => theme.fg("accent", s),
      selectList: {
        selectedPrefix: (t) => theme.fg("accent", t),
        selectedText: (t) => theme.fg("accent", t),
        description: (t) => theme.fg("muted", t),
        scrollInfo: (t) => theme.fg("dim", t),
        noMatch: (t) => theme.fg("warning", t),
      },
    };
    this.editor = new Editor(tui as TUI, editorTheme);
    this.editor.onSubmit = (text) => {
      this.editing = false;
      this.editor.setText("");
      this.state = setOther(this.state, text);
      if (isAnswered(this.state.answers[this.state.tab])) this.advance();
      this.refresh();
    };
  }

  /** Set by the TUI. Propagated to the editor so it emits CURSOR_MARKER, keeping the IME candidate window at the caret. */
  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.syncEditorFocus();
  }

  private get editing(): boolean {
    return this._editing;
  }

  private set editing(value: boolean) {
    this._editing = value;
    this.syncEditorFocus();
  }

  private syncEditorFocus(): void {
    const want = this._focused && this._editing;
    if (this.editor.focused !== want) {
      this.editor.focused = want;
      this.cached = undefined;
    }
  }

  private get onReview(): boolean {
    return this.state.tab === this.state.questions.length;
  }

  private refresh(): void {
    this.cached = undefined;
    this.tui.requestRender();
  }

  invalidate(): void {
    this.cached = undefined;
  }

  private startEditing(): void {
    this.editing = true;
    this.editor.setText(this.state.answers[this.state.tab].other ?? "");
  }

  private advance(): void {
    this.state = advance(this.state);
    this.advancedAt = Date.now();
  }

  /** Enter / number on the current row. */
  private activate(): void {
    const q = this.state.questions[this.state.tab];
    const row = this.state.cursor[this.state.tab];
    if (isOtherRow(q, row)) return this.startEditing();
    if (q.multiSelect) {
      if (!isAnswered(this.state.answers[this.state.tab])) this.state = toggle(this.state);
    } else {
      this.state = choose(this.state);
    }
    this.advance();
  }

  handleInput(data: string): void {
    if (this.editing) {
      if (matchesKey(data, Key.escape)) {
        this.editing = false;
        this.editor.setText("");
      } else {
        this.editor.handleInput(data);
      }
      return this.refresh();
    }

    // An Enter that answers a question must not also answer the next one. Kitty-protocol
    // key-repeat events (Enter held a little long) and duplicate Enters sent by some
    // terminals/IMEs would otherwise pick the preselected answer and skip ahead to Submit.
    if (matchesKey(data, Key.enter) && (isKeyRepeat(data) || Date.now() - this.advancedAt < ENTER_GUARD_MS)) return;
    if (matchesKey(data, Key.escape)) return this.done({ cancelled: true });
    if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
      this.state = moveTab(this.state, 1);
      return this.refresh();
    }
    if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) {
      this.state = moveTab(this.state, -1);
      return this.refresh();
    }

    if (this.onReview) {
      if (matchesKey(data, Key.enter) && canSubmit(this.state)) this.done({ cancelled: false, state: this.state });
      return;
    }

    const q = this.state.questions[this.state.tab];
    if (matchesKey(data, Key.up)) this.state = moveCursor(this.state, -1);
    else if (matchesKey(data, Key.down)) this.state = moveCursor(this.state, 1);
    else if (matchesKey(data, Key.space)) {
      if (isOtherRow(q, this.state.cursor[this.state.tab])) this.startEditing();
      else this.state = q.multiSelect ? toggle(this.state) : choose(this.state);
    } else if (matchesKey(data, Key.enter)) this.activate();
    else if (/^[1-9]$/.test(data) && Number(data) <= rowCount(q)) {
      this.state = setCursor(this.state, Number(data) - 1);
      if (q.multiSelect && !isOtherRow(q, this.state.cursor[this.state.tab])) this.state = toggle(this.state);
      else this.activate();
    } else return;
    this.refresh();
  }

  render(width: number): string[] {
    if (this.cached) return this.cached;
    const { theme } = this;
    const w = Math.max(1, width);
    const lines: string[] = [];
    const add = (prefix: string, text: string) => {
      const pw = visibleWidth(prefix);
      if (pw >= w) return void lines.push(...wrapTextWithAnsi(prefix + text, w));
      wrapTextWithAnsi(text, w - pw).forEach((l, i) => lines.push((i === 0 ? prefix : " ".repeat(pw)) + l));
    };

    lines.push(theme.fg("accent", "─".repeat(w)));

    // Tab bar
    const tabs = this.state.questions.map((q, i) => {
      const done = isAnswered(this.state.answers[i]);
      const text = ` ${done ? "■" : "□"} ${q.title} `;
      return i === this.state.tab ? theme.bg("selectedBg", theme.fg("text", text)) : theme.fg(done ? "success" : "muted", text);
    });
    const submit = " ✓ Submit ";
    tabs.push(this.onReview ? theme.bg("selectedBg", theme.fg("text", submit)) : theme.fg(canSubmit(this.state) ? "success" : "dim", submit));
    add(" ", tabs.join(" "));
    lines.push("");

    if (this.onReview) {
      add(" ", theme.fg("accent", theme.bold("Review your answers")));
      lines.push("");
      this.state.questions.forEach((q, i) => {
        const labels = answerLabels(q, this.state.answers[i]);
        add(" ", theme.fg("muted", `${q.title}: `) + (labels.length ? theme.fg("text", labels.join("; ")) : theme.fg("warning", "(unanswered)")));
      });
      lines.push("");
      add(" ", canSubmit(this.state) ? theme.fg("success", "Press Enter to submit") : theme.fg("warning", "Answer every question to submit"));
    } else {
      const q = this.state.questions[this.state.tab];
      const a = this.state.answers[this.state.tab];
      const cursor = this.state.cursor[this.state.tab];
      add(" ", theme.fg("text", theme.bold(q.question)));
      if (q.multiSelect) add(" ", theme.fg("dim", "(select all that apply)"));
      lines.push("");
      for (let i = 0; i < rowCount(q); i++) {
        const other = isOtherRow(q, i);
        const picked = other ? Boolean(a.other) : a.selected.includes(i);
        const mark = q.multiSelect ? (picked ? "[x] " : "[ ] ") : picked ? "● " : "○ ";
        const label = other ? (a.other ? `Other: ${a.other}` : q.options.length ? "Other (type your answer)" : "Type your answer") : q.options[i].label;
        const rec = i === q.recommended ? theme.fg("success", " (recommended)") : "";
        const pointer = i === cursor ? theme.fg("accent", "> ") : "  ";
        add(pointer, theme.fg(i === cursor ? "accent" : "text", `${i + 1}. ${mark}${label}`) + rec);
        const desc = other ? undefined : q.options[i].description;
        if (desc) add("       ", theme.fg("muted", desc));
      }
      if (this.editing) {
        lines.push("");
        add(" ", theme.fg("muted", "Your answer:"));
        for (const l of this.editor.render(Math.max(1, w - 2))) lines.push(` ${l}`);
      }
    }

    lines.push("");
    const help = this.editing
      ? "Enter save • Esc back"
      : this.onReview
        ? "Enter submit • Tab/←→ questions • Esc cancel"
        : this.state.questions[this.state.tab].multiSelect
          ? "↑↓ move • Space/1-9 toggle • Enter next • Tab/←→ questions • Esc cancel"
          : "↑↓ move • Enter/1-9 select • Tab/←→ questions • Esc cancel";
    add(" ", theme.fg("dim", help));
    lines.push(theme.fg("accent", "─".repeat(w)));
    this.cached = lines;
    return lines;
  }
}
