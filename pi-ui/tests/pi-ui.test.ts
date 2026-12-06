import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import piUi from "../src/index.ts";
import { AGENT_SUMMARY_ENTRY_TYPE } from "../src/feature/agent-summary/index.ts";
import { applyPromptEditor, clearPromptEditor } from "../src/feature/shell/prompt-editor.ts";
import { contextHealth, summarizeUsage } from "../src/feature/context.ts";

test("themes contain only cc-dark and cc-light and are valid theme JSON", () => {
	const themesDir = join(import.meta.dirname, "..", "themes");
	assert.equal(existsSync(join(themesDir, "cc-dark.json")), true);
	assert.equal(existsSync(join(themesDir, "cc-light.json")), true);
	assert.equal(existsSync(join(themesDir, "cc-dark-hc.json")), false);
	assert.equal(existsSync(join(themesDir, "cc-light-hc.json")), false);

	const dark = JSON.parse(readFileSync(join(themesDir, "cc-dark.json"), "utf8"));
	const light = JSON.parse(readFileSync(join(themesDir, "cc-light.json"), "utf8"));
	assert.equal(dark.name, "cc-dark");
	assert.equal(dark.appearance, "dark");
	assert.equal(light.name, "cc-light");
	assert.equal(light.appearance, "light");
});

test("pi-ui registers expected commands, uses Pi native footer, and omits removed features", () => {
	const commands = new Map<string, unknown>();
	const events = new Map<string, unknown[]>();
	const entryRenderers = new Map<string, (entry: any, options: any, theme: any) => any>();
	const markdownTransformers: unknown[] = [];

	const pi = {
		registerCommand(name: string, def: unknown) {
			commands.set(name, def);
		},
		on(name: string, handler: unknown) {
			const list = events.get(name) ?? [];
			list.push(handler);
			events.set(name, list);
		},
		registerEntryRenderer(type: string, renderer: any) {
			entryRenderers.set(type, renderer);
		},
		registerTool() {},
		registerMarkdownTransformer(fn: unknown) {
			markdownTransformers.push(fn);
		},
		getCommands() {
			return [];
		},
		getAllTools() {
			return [];
		},
		getSettings() {
			return {};
		},
		getThinkingLevel() {
			return "high";
		},
		appendEntry() {},
	} as unknown as ExtensionAPI;

	piUi(pi);

	assert.equal(commands.has("ccstyle"), true);
	assert.equal(commands.has("context"), true);

	// Removed features / dual-line statusline
	assert.equal(commands.has("statusline"), false);
	assert.equal(commands.has("undo"), false);
	assert.equal(commands.has("clear"), false);
	assert.equal(commands.has("exit"), false);
	assert.equal(commands.has("loaded"), false);
	assert.equal(markdownTransformers.length, 0);

	// Agent summary renderer: <2 tools >=1s renders Worked for Xs; >=2 tools renders tool summary
	const renderer = entryRenderers.get(AGENT_SUMMARY_ENTRY_TYPE);
	assert.ok(renderer);
	const theme = {
		fg: (_c: string, text: string) => text,
		italic: (text: string) => text,
		getFgAnsi: () => "",
	};

	const shortNoTools = renderer!(
		{ data: { commands: 0, reads: 0, edits: 0, others: 0, failed: 0, durationMs: 500 } },
		{},
		theme,
	);
	assert.equal(shortNoTools, undefined);

	const worked = renderer!(
		{ data: { commands: 0, reads: 0, edits: 0, others: 0, failed: 0, durationMs: 12_000 } },
		{},
		theme,
	);
	assert.ok(worked);
	const workedLines: string[] = worked.render(80);
	assert.match(workedLines.join("\n"), /✻ Worked for 12s/);

	const multiTools = renderer!(
		{
			data: {
				commands: 1,
				reads: 2,
				edits: 0,
				others: 0,
				failed: 0,
				durationMs: 15_000,
				endedAt: Date.now(),
			},
		},
		{},
		theme,
	);
	assert.ok(multiTools);
	const multiLines: string[] = multiTools.render(80);
	assert.match(multiLines.join("\n"), /✻ Ran 1 command, read 2 files/);
});

test("prompt-editor preserves wrapped factory chain symbol for pi-trans compatibility", () => {
	const WRAPPED = Symbol.for("pi:wrapped-editor-factory");
	const baseFactory = (tui: any, theme: any, kb: any) => new CustomEditor(tui, theme, kb);
	let activeFactory: any = baseFactory;

	const ctx = {
		hasUI: true,
		ui: {
			getEditorComponent: () => activeFactory,
			setEditorComponent: (factory: any) => {
				activeFactory = factory;
			},
			notify() {},
		},
	} as any;

	applyPromptEditor(ctx, { force: true });
	assert.notEqual(activeFactory, baseFactory);
	assert.equal(activeFactory[WRAPPED], baseFactory);
	clearPromptEditor(ctx, { force: true });
	assert.equal(activeFactory, baseFactory);
});

test("context summarizeUsage and contextHealth work cleanly", () => {
	const totals = summarizeUsage([
		{
			type: "message",
			message: {
				role: "assistant",
				usage: { input: 100, output: 50, cacheRead: 20, cacheWrite: 10, cost: { total: 0.02 } },
			},
		},
		{
			type: "message",
			message: {
				role: "assistant",
				usage: { input: 40, output: 30, cacheRead: 10, cacheWrite: 0, cost: { total: 0.01 } },
			},
		},
	]);

	assert.equal(totals.input, 140);
	assert.equal(totals.output, 80);
	assert.equal(totals.cacheRead, 30);
	assert.equal(totals.cacheWrite, 10);
	assert.ok(Math.abs(totals.cost - 0.03) < 1e-9);
	assert.equal(contextHealth(30).label, "Plenty of room");
	assert.equal(contextHealth(96).label, "Nearly full");
});
