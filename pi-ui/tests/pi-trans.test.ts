import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { TranslationEditor } from "../../pi-trans/src/editor.ts";
import { createTrans } from "../../pi-trans/src/index.ts";
import { installPromptEditor, removePromptEditor, type EditorFactory } from "../src/editor.ts";

for (const uiFirst of [true, false]) {
	test(`pi-ui ${uiFirst ? "before" : "after"} pi-trans: full rows, translation border and submit`, async (t) => {
		const directory = await mkdtemp(join(tmpdir(), "pi-ui-trans-"));
		t.after(() => rm(directory, { recursive: true, force: true }));
		await writeFile(join(directory, "settings.json"), JSON.stringify({ autoSend: true }));
		type Handler = (event: unknown, ctx: ExtensionContext) => Promise<void>;
		const handlers = new Map<string, Handler>();
		const pi = {
			on: (name: string, fn: Handler) => handlers.set(name, fn),
			registerShortcut() {}, registerMarkdownTransformer() {},
		} as unknown as ExtensionAPI;
		const tui = { terminal: { rows: 40, columns: 80 }, requestRender() {} };
		const theme = { borderColor: (s: string) => s, selectList: {} };
		let current: EditorFactory | undefined;
		let view: ReturnType<EditorFactory> | undefined;
		const ctx = {
			hasUI: true, mode: "tui", sessionManager: { getSessionId: () => "test" },
			ui: {
				setWidget() {}, setStatus() {}, notify: assert.fail,
				getEditorComponent: () => current,
				setEditorComponent(factory?: EditorFactory) {
					current = factory;
					view = factory?.(tui as never, theme as never, getKeybindings() as never);
				},
			},
		} as unknown as ExtensionContext;
		let translated: string[] = [];
		createTrans(pi, {
			directory, selectionDisplay: "terminal",
			translate: async (texts) => {
				translated = [...texts];
				return ["English replyZ"];
			},
		});
		if (uiFirst) installPromptEditor(ctx);
		await handlers.get("session_start")!({}, ctx);
		if (!uiFirst) installPromptEditor(ctx);
		try {
			assert.ok(view instanceof TranslationEditor);
			view.focused = true;
			for (const padding of [0, 1, 2, 3]) {
				view.setPaddingX(padding);
				for (const draft of ["abcdefghijkZ", "  aQ", "中文🙂abcdefghiZ"]) {
					view.setText(draft);
					for (const width of [16, 13, 12, 10, 24]) {
						const rows = view.render(width);
						assert.ok(rows.every((row) => visibleWidth(row) <= width));
						const body = rows.slice(1, -1).map(stripTerminalSequences);
						assert.match(body[0]!, /^ *❯ /);
						assert.equal(body.map((row) => row.slice(Math.max(2, padding)).trimEnd()).join(""), draft);
					}
				}
			}
			assert.ok(view.interceptSubmit);
			let submitted = "";
			view.onSubmit = (text) => { submitted = text; };
			view.handleInput("\r");
			assert.match(stripTerminalSequences(view.render(60)[0]!), /Translating draft/);
			await new Promise((resolve) => setImmediate(resolve));
			assert.deepEqual(translated, ["中文🙂abcdefghiZ"]);
			assert.equal(submitted, "English replyZ");
			assert.equal(view.getText(), "");
		} finally {
			if (uiFirst) removePromptEditor(ctx);
			await handlers.get("session_shutdown")!({}, ctx);
			if (!uiFirst) removePromptEditor(ctx);
		}
		assert.equal(current, undefined);
	});
}
