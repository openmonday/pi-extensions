import assert from "node:assert/strict";
import test from "node:test";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, setKeybindings } from "@earendil-works/pi-tui";
import { attachTranslationEditor } from "../src/editor.ts";

const kb = new KeybindingsManager(TUI_KEYBINDINGS);
setKeybindings(kb);

function create() {
  const tui = { requestRender() {}, terminal: { columns: 80, rows: 24 } } as any;
  const theme = { borderColor: (s: string) => s, selectList: {} } as any;
  const editor = new CustomEditor(tui, theme, kb as any, { embedWorkingStatus: true });
  const handle = attachTranslationEditor(editor, tui, theme);
  const intercepted: string[] = [];
  handle.interceptSubmit = draft => { intercepted.push(draft); return true; };
  return { editor, handle, intercepted };
}

test("Shift+Enter inserts a newline instead of triggering auto-send", () => {
  for (const key of ["\n", "\x1b[13;2u", "\x1b[27;2;13~", "\x1b\r", "\x1b[13;2~"]) {
    const { editor, intercepted } = create();
    editor.setText("hello");
    editor.handleInput(key);
    assert.deepEqual(intercepted, [], JSON.stringify(key));
    assert.equal(editor.getText(), "hello\n", JSON.stringify(key));
  }
});

test("Enter still triggers auto-send", () => {
  const { editor, intercepted } = create();
  editor.setText("hello");
  editor.handleInput("\r");
  assert.deepEqual(intercepted, ["hello"]);
});

test("attachTranslationEditor composes cleanly with any decorated CustomEditor", () => {
  const tui = { requestRender() {}, terminal: { columns: 80, rows: 24 } } as any;
  const theme = { borderColor: (s: string) => s, selectList: {} } as any;
  const base = new CustomEditor(tui, theme, kb as any, { embedWorkingStatus: true });
  // Simulate another extension decorating line 1 of render() (e.g. a prompt prefix).
  const origRender = base.render.bind(base);
  base.render = (w: number) => {
    const lines = origRender(w);
    if (lines.length >= 3) lines[1] = `> ${lines[1]!.slice(2)}`;
    return lines;
  };
  const handle = attachTranslationEditor(base, tui, theme);
  const intercepted: string[] = [];
  handle.interceptSubmit = draft => { intercepted.push(draft); return true; };
  handle.setTranslation("Translating draft");
  base.setText("hello");
  const rows = base.render(60);
  assert.match(rows[0]!, /Translating draft/);
  assert.match(rows[1]!, /^> /);
  base.handleInput("\r");
  assert.deepEqual(intercepted, ["hello"]);
  handle.dispose();
  assert.doesNotMatch(base.render(60)[0]!, /Translating draft/);
});
