// TUI pieces: a filterable checklist, a cancellable loader wrapper and a
// transcript card for command results.
import { BorderedLoader, type ExtensionCommandContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, type TUI, visibleWidth } from "@earendil-works/pi-tui";

export interface CheckItem {
  id: string;
  label: string;
  hint?: string;
  checked: boolean;
  tag?: { text: string; color: "success" | "warning" | "error" | "muted" | "accent" };
}

/** Pure state for the checklist so it can be tested without a terminal. */
export class ChecklistState {
  filter = "";
  cursor = 0;
  scroll = 0;
  readonly items: CheckItem[];
  constructor(items: CheckItem[]) {
    this.items = items;
  }

  visible(): CheckItem[] {
    const f = this.filter.toLowerCase();
    if (!f) return this.items;
    const terms = f.split(/\s+/).filter(Boolean);
    return this.items.filter((i) => terms.every((t) => `${i.label} ${i.hint ?? ""} ${i.tag?.text ?? ""}`.toLowerCase().includes(t)));
  }

  move(delta: number) {
    const n = this.visible().length;
    if (!n) return;
    this.cursor = Math.max(0, Math.min(n - 1, this.cursor + delta));
  }

  toggle() {
    const item = this.visible()[this.cursor];
    if (item) item.checked = !item.checked;
  }

  /** Check all visible items, or uncheck them all when they are already all checked. */
  toggleAll() {
    const vis = this.visible();
    const target = !vis.every((i) => i.checked);
    for (const i of vis) i.checked = target;
  }

  setFilter(text: string) {
    this.filter = text;
    this.cursor = 0;
    this.scroll = 0;
  }

  selected(): string[] {
    return this.items.filter((i) => i.checked).map((i) => i.id);
  }
}

export class Checklist {
  private cache?: { width: number; lines: string[] };
  private tui: Pick<TUI, "requestRender"> & { terminal?: { rows: number } };
  private theme: Theme;
  private title: string;
  private subtitle: string | undefined;
  readonly state: ChecklistState;
  private done: (ids: string[] | undefined) => void;

  constructor(
    tui: Pick<TUI, "requestRender"> & { terminal?: { rows: number } },
    theme: Theme,
    title: string,
    subtitle: string | undefined,
    state: ChecklistState,
    done: (ids: string[] | undefined) => void,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.title = title;
    this.subtitle = subtitle;
    this.state = state;
    this.done = done;
  }

  invalidate() {
    this.cache = undefined;
  }

  private refresh() {
    this.cache = undefined;
    this.tui.requestRender();
  }

  handleInput(data: string) {
    const s = this.state;
    if (matchesKey(data, Key.escape)) {
      if (s.filter) s.setFilter("");
      else return this.done(undefined);
    } else if (matchesKey(data, Key.enter)) return this.done(s.selected());
    else if (matchesKey(data, Key.up)) s.move(-1);
    else if (matchesKey(data, Key.down)) s.move(1);
    else if (matchesKey(data, Key.pageUp)) s.move(-10);
    else if (matchesKey(data, Key.pageDown)) s.move(10);
    else if (matchesKey(data, Key.space) || matchesKey(data, Key.tab)) {
      s.toggle();
      s.move(1);
    } else if (matchesKey(data, Key.ctrl("a"))) s.toggleAll();
    else if (matchesKey(data, Key.backspace)) s.setFilter(s.filter.slice(0, -1));
    else if (data && !/[\x00-\x1f\x7f]/.test(data)) s.setFilter(s.filter + data);
    else return;
    this.refresh();
  }

  render(width: number): string[] {
    if (this.cache?.width === width) return this.cache.lines;
    const { theme, state } = this;
    const w = Math.max(10, width);
    const lines: string[] = [];
    const push = (s: string) => lines.push(truncateToWidth(s, w));
    push(theme.fg("accent", "─".repeat(w)));
    push(` ${theme.fg("accent", theme.bold(this.title))}`);
    if (this.subtitle) push(` ${theme.fg("muted", this.subtitle)}`);
    const vis = state.visible();
    const count = `${state.selected().length} selected · ${vis.length}/${state.items.length} shown`;
    push(` ${theme.fg("muted", "Filter:")} ${state.filter}${theme.fg("accent", "▏")}  ${theme.fg("dim", count)}`);
    lines.push("");
    const rows = Math.max(5, Math.min(18, (this.tui.terminal?.rows ?? 30) - 12));
    if (state.cursor < state.scroll) state.scroll = state.cursor;
    if (state.cursor >= state.scroll + rows) state.scroll = state.cursor - rows + 1;
    const labelWidth = Math.min(48, Math.max(...vis.map((i) => visibleWidth(i.label)), 10));
    for (let i = state.scroll; i < Math.min(vis.length, state.scroll + rows); i++) {
      const item = vis[i];
      const active = i === state.cursor;
      const pointer = active ? theme.fg("accent", "› ") : "  ";
      const box = item.checked ? theme.fg("success", "[x]") : theme.fg("dim", "[ ]");
      const label = truncateToWidth(item.label, labelWidth);
      const pad = " ".repeat(Math.max(0, labelWidth - visibleWidth(label)));
      const tag = item.tag ? ` ${theme.fg(item.tag.color, item.tag.text)}` : "";
      const hint = item.hint ? ` ${theme.fg("dim", item.hint)}` : "";
      push(`${pointer}${box} ${active ? theme.fg("accent", label) : label}${pad}${tag}${hint}`);
    }
    if (!vis.length) push(theme.fg("warning", "  no matches"));
    const hidden = vis.length - Math.min(vis.length, state.scroll + rows);
    lines.push(hidden > 0 ? theme.fg("dim", `  … ${hidden} more`) : "");
    push(` ${theme.fg("dim", "type to filter · ↑↓ move · space toggle · ctrl+a toggle shown · enter confirm · esc clear/cancel")}`);
    push(theme.fg("accent", "─".repeat(w)));
    this.cache = { width, lines };
    return lines;
  }
}

export async function pickMany(
  ctx: ExtensionCommandContext,
  title: string,
  items: CheckItem[],
  subtitle?: string,
): Promise<string[] | undefined> {
  if (ctx.mode !== "tui") {
    ctx.ui.notify(`${title}: interactive selection needs the TUI`, "error");
    return undefined;
  }
  return ctx.ui.custom<string[] | undefined>((tui, theme, _kb, done) => new Checklist(tui, theme, title, subtitle, new ChecklistState(items), done), {
    blocked: { kind: "question", message: title },
  });
}

/** Run async work behind a cancellable loader. Resolves undefined when cancelled. */
export async function withLoader<T>(ctx: ExtensionCommandContext, message: string, work: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
  if (ctx.mode !== "tui") {
    ctx.ui.setStatus("pi-relay", message);
    try {
      return await work(new AbortController().signal);
    } finally {
      ctx.ui.setStatus("pi-relay", undefined);
    }
  }
  let failure: unknown;
  let failed = false;
  const result = await ctx.ui.custom<T | undefined>((tui, theme, _kb, done) => {
    const loader = new BorderedLoader(tui, theme, `${message} (esc to cancel)`);
    loader.onAbort = () => done(undefined);
    work(loader.signal).then(
      (value) => done(value),
      (error) => {
        failure = error;
        failed = !loader.signal.aborted;
        done(undefined);
      },
    );
    return loader;
  });
  if (failed) throw failure;
  return result;
}

/** Lines are plain text; leading ✓ ✗ ! markers are colored. */
/** Left-align columns of plain text. */
