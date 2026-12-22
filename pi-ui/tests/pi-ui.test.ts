import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	AssistantMessageComponent,
	CustomEditor,
	ToolExecutionComponent,
	UserMessageComponent,
	discoverAndLoadExtensions,
	initTheme,
	type ExtensionAPI,
	type ToolRendererResolver,
} from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider, Container, ScrollView, Spacer, TuiAltScreen, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import piUi, {
	DEFAULT_OPTIONS,
	MASCOT_DESIGN_COUNT,
	MASCOT_FRAME_COUNT,
	MASCOT_MAX_WIDTH,
	MASCOT_ROW_COUNT,
	MASCOT_WIDTH,
	ToolGroupComponent,
	collectContextParts,
	computeInlineSpans,
	config,
	contextHealth,
	createEditorFactory,
	createFooterComponent,
	createHeaderComponent,
	decorateEditor,
	displayPath,
	failureSummaryText,
	formatContextReport,
	formatSummary,
	formatToolDuration,
	formatUserMessageLines,
	toolCallSummary,
	headerSceneWidth,
	installAnchoredToolExpand,
	cacheHitRate,
	contextGauge,
	formatStatus,
	renderFooter,
	resolveDiffPalette,
	shortenPath,
	tailPath,
	indentContinuationLine,
	installToolGrouping,
	installUserMessageStyle,
	mascotDesignName,
	mascotFrame,
	mascotFrameCount,
	randomDesign,
	parseDiff,
	prefixPromptLine,
	renderHeaderLines,
	resolveUsedTokens,
	rowsForContent,
	setOptions,
	summarizeDiff,
	summarizeUsage,
	truncatePathToWidth,
} from "../src/index.ts";

/** Theme stub: keeps text readable while still proving color helpers were used. */
function themeSpy() {
	const calls: string[] = [];
	const token = (r: number, g: number, b: number) => ({ kind: "rgb" as const, r, g, b });
	const theme = {
		calls,
		// Tokens the moon ramp resolves against; only presence and shape matter here.
		colors: {
			accent: token(120, 180, 240),
			warning: token(230, 200, 140),
			error: token(220, 90, 80),
			text: token(230, 232, 238),
			dim: token(70, 76, 92),
			borderMuted: token(50, 54, 66),
		},
		style(text: string, options: { fg?: unknown }) {
			calls.push(options.fg ? "style" : "style-none");
			return `\u001b[38;2;200;200;200m${text}\u001b[39m`;
		},
		fg(color: string, text: string) {
			calls.push(color);
			return `\u001b[36m${text}\u001b[39m`;
		},
		bg(_color: string, text: string) {
			return text;
		},
		bold(text: string) {
			return text;
		},
		italic(text: string) {
			return text;
		},
		dim(text: string) {
			return text;
		},
		underline(text: string) {
			return text;
		},
		strikethrough(text: string) {
			return text;
		},
	};
	return theme;
}

const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, "");

function fakePi() {
	const commands = new Map<string, unknown>();
	const events = new Map<string, unknown[]>();
	const toolRenderers: unknown[] = [];
	const pi = {
		registerCommand(name: string, definition: unknown) {
			commands.set(name, definition);
		},
		on(name: string, handler: unknown) {
			events.set(name, [...(events.get(name) ?? []), handler]);
		},
		registerToolRenderer(resolver: unknown) {
			toolRenderers.push(resolver);
		},
		getSettings() {
			return {};
		},
		getAllTools() {
			return [];
		},
	} as unknown as ExtensionAPI;
	return { pi, commands, events, toolRenderers };
}

test("registers only the public surfaces: /context and one tool renderer resolver", () => {
	const { pi, commands, events, toolRenderers } = fakePi();
	piUi(pi);

	assert.deepEqual([...commands.keys()], ["context"]);
	assert.equal(toolRenderers.length, 1);
	assert.deepEqual([...events.keys()], ["session_start", "session_shutdown"]);
});

test("switches disable features and unknown keys are ignored", () => {
	const off = setOptions({ header: false, toolCards: false, contextCommand: false, bogus: 1 } as Record<string, unknown>);
	assert.equal(off.header, false);
	assert.equal(off.contextCommand, false);
	assert.equal(off.editorPrefix, true);
	assert.equal("bogus" in off, false);

	const { pi, commands, toolRenderers } = fakePi();
	piUi(pi, { contextCommand: false, toolCards: false });
	assert.equal(commands.size, 0);
	assert.equal(toolRenderers.length, 0);

	setOptions(undefined);
	assert.deepEqual({ ...DEFAULT_OPTIONS }, { ...DEFAULT_OPTIONS });
});

test("defers pi.getSettings() until session_start and merges overrides on top", async () => {
	let initialized = false;
	let headerCalls = 0;
	let footerCalls = 0;
	const notifications: string[] = [];
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const events = new Map<string, Array<(event: unknown, ctx: unknown) => Promise<void>>>();
	const toolRenderers: ToolRendererResolver[] = [];

	const pi = {
		registerCommand(name: string, definition: { handler: (args: string, ctx: unknown) => Promise<void> }) {
			commands.set(name, definition);
		},
		on(name: string, handler: (event: unknown, ctx: unknown) => Promise<void>) {
			events.set(name, [...(events.get(name) ?? []), handler]);
		},
		registerToolRenderer(resolver: ToolRendererResolver) {
			toolRenderers.push(resolver);
		},
		getSettings() {
			if (!initialized) {
				throw new Error("Extension runtime not initialized. Action methods cannot be called during extension loading.");
			}
			return {
				"pi-ui": {
					header: false,
					toolCards: false,
					contextCommand: false,
				},
			};
		},
		getAllTools() {
			return [];
		},
	} as unknown as ExtensionAPI;

	piUi(pi, { footer: false });

	initialized = true;
	const sessionStart = events.get("session_start")?.[0];
	assert.ok(sessionStart);

	const fakeCtx = {
		hasUI: true,
		cwd: "/tmp/project",
		ui: {
			theme: themeSpy(),
			setHeader() {
				headerCalls += 1;
			},
			setFooter() {
				footerCalls += 1;
			},
			setWorkingIndicator() {},
			setWorkingMessage() {},
			getEditorComponent() {
				return undefined;
			},
			setEditorComponent() {},
			notify(message: string) {
				notifications.push(message);
			},
		},
	};

	await sessionStart({}, fakeCtx);
	assert.equal(config.header, false);
	assert.equal(config.footer, false);
	assert.equal(config.toolCards, false);
	assert.equal(config.contextCommand, false);
	assert.equal(headerCalls, 0);
	assert.equal(footerCalls, 0);

	const passthrough = { renderShell: "default" as const };
	assert.equal(toolRenderers[0]?.("edit", () => passthrough), passthrough);

	await commands.get("context")?.handler("", fakeCtx);
	assert.deepEqual(notifications, ["/context is disabled by pi-ui settings."]);

	setOptions(undefined);
});

test("loads cleanly through Pi's extension loader without calling action methods", async () => {
	const isolatedDir = mkdtempSync(join(tmpdir(), "pi-ui-loader-"));
	try {
		const result = await discoverAndLoadExtensions(
			[new URL("../src/index.ts", import.meta.url).pathname],
			isolatedDir,
			isolatedDir,
		);
		assert.deepEqual(result.errors, []);
		assert.equal(result.extensions.length, 1);
		assert.deepEqual([...result.extensions[0]!.commands.keys()], ["context"]);
		assert.equal(result.extensions[0]!.toolRenderers?.length, 1);
		assert.deepEqual([...result.extensions[0]!.handlers.keys()], ["session_start", "session_shutdown"]);
	} finally {
		rmSync(isolatedDir, { recursive: true, force: true });
	}
});

test("every moon design keeps a constant row count, adapts to width, and loops smoothly", () => {
	const theme = themeSpy();
	for (let design = 0; design < MASCOT_DESIGN_COUNT; design++) {
		const frames = mascotFrameCount(design);
		assert.ok(frames > 1 && frames <= MASCOT_FRAME_COUNT, `design ${design} frames`);

		// Sample across the cycle plus wrap-around to verify seamless looping without freezing.
		const sampleFrames = [0, 1, Math.floor(frames / 3), Math.floor((frames * 2) / 3), frames - 1, frames];
		const rendered = sampleFrames.map((frame) => mascotFrame(frame, theme as never, design));
		for (const rows of rendered) {
			assert.equal(rows.length, MASCOT_ROW_COUNT, `design ${design} rows`);
			for (const row of rows) {
				assert.equal(visibleWidth(row), MASCOT_WIDTH, `design ${design} width`);
			}
		}
		// Frame `frames` wraps cleanly back to frame `0`.
		assert.deepEqual(rendered[rendered.length - 1], rendered[0], `design ${design} wraps cleanly`);
		// The animation must visibly change across the loop rather than staying static.
		assert.notDeepEqual(rendered[0], rendered[2], `design ${design} animates`);

		// Responsive widths keep exact requested columns and constant height.
		for (const width of [20, 48, MASCOT_MAX_WIDTH]) {
			const rows = mascotFrame(0, theme as never, design, width);
			assert.equal(rows.length, MASCOT_ROW_COUNT);
			for (const row of rows) assert.equal(visibleWidth(row), width);
		}
	}
});

test("a design is picked at random per session with ASCII names", () => {
	assert.equal(randomDesign(() => 0), 0);
	assert.equal(randomDesign(() => 0.999), MASCOT_DESIGN_COUNT - 1);
	assert.equal(randomDesign(() => 1), 0);
	for (let design = 0; design < MASCOT_DESIGN_COUNT; design++) {
		assert.match(mascotDesignName(design), /^[\x20-\x7e]+$/);
	}
});

test("startup header renders only the centered moon scene without text and animates continuously", async () => {
	const theme = themeSpy();
	for (const width of [24, 60, 120]) {
		const first = renderHeaderLines(width, theme as never, 0, 0);
		assert.equal(first.length, MASCOT_ROW_COUNT);
		for (const row of first) assert.ok(visibleWidth(row) <= width);
		const text = plain(first.join("\n"));
		// No welcome copy, model line, cwd, or shortcut hints.
		assert.doesNotMatch(text, /[A-Za-z0-9]/);
		assert.doesNotMatch(text, /Welcome|commands|bash|help/);
	}
	assert.equal(headerSceneWidth(120), MASCOT_MAX_WIDTH);
	assert.equal(headerSceneWidth(24), 24);

	// The header component ticks continuously until disposed.
	let renders = 0;
	const tui = { requestRender: () => { renders += 1; } };
	const header = createHeaderComponent(tui as never, theme as never, {
		animate: true,
		design: 0,
		intervalMs: 10,
	});
	const initial = header.render(80);
	await new Promise((resolve) => setTimeout(resolve, 55));
	const later = header.render(80);
	const rendersBeforeDispose = renders;
	header.dispose();
	await new Promise((resolve) => setTimeout(resolve, 35));
	assert.ok(rendersBeforeDispose >= 2, `expected continuous renders, got ${rendersBeforeDispose}`);
	assert.notDeepEqual(initial, later);
	assert.equal(renders, rendersBeforeDispose, "dispose stops the animation timer");
});

test("prompt prefix adds ❯ and hangs wrapped rows two columns under the text", () => {
	const contentRows = ["  first line", "  second line", "  third line"];
	const lines = ["╭──╮", ...contentRows, "╰──╯"];
	const editor = {
		render: () => [...lines],
		invalidate() {},
	} as never;

	decorateEditor(editor);
	const rendered = (editor as unknown as { render: (w: number) => string[] }).render(40);
	assert.equal(rendered[0], "╭──╮");
	assert.equal(rendered[1], "❯ first line");
	assert.equal(rendered[2], "  second line");
	assert.equal(rendered[3], "  third line");
	assert.equal(rendered[4], "╰──╯");

	// Blank rows (trailing empty line, image rows) stay untouched.
	assert.equal(prefixPromptLine("   "), "   ");
	assert.equal(indentContinuationLine(""), "");

	// Leading ANSI sequences are preserved intact and never sliced in half.
	assert.equal(prefixPromptLine("\u001b[38;2;200;100;50m→ context"), "\u001b[38;2;200;100;50m❯ → context");
	assert.equal(indentContinuationLine("\u001b[38;2;200;100;50m  → context"), "\u001b[38;2;200;100;50m  → context");
});

test("decorated editor preserves slash-command autocomplete content and bottom border", async () => {
	const tui = { terminal: { rows: 40, columns: 80 }, requestRender() {} };
	const editorTheme = {
		borderColor: (s: string) => `\u001b[38;2;80;90;110m${s}\u001b[39m`,
		selectList: {
			selectedPrefix: (s: string) => `\u001b[36m${s}\u001b[39m`,
			selectedText: (s: string) => `\u001b[38;2;200;100;50m${s}\u001b[39m`,
			description: (s: string) => `\u001b[90m${s}\u001b[39m`,
			scrollInfo: (s: string) => `\u001b[90m${s}\u001b[39m`,
			noMatch: (s: string) => `\u001b[90m${s}\u001b[39m`,
		},
	};
	const kb = { matches: () => false, getKeys: () => [] };

	for (const paddingX of [0, 1, 2]) {
		const editor = new CustomEditor(tui as never, editorTheme as never, kb as never, { paddingX });
		editor.focused = true;
		editor.setAutocompleteProvider(
			new CombinedAutocompleteProvider(
				[
					{ name: "context", description: "Show context usage" },
					{ name: "help", description: "Show help" },
					{ name: "model", description: "Switch model" },
				],
				process.cwd(),
			),
		);
		editor.handleInput("/");
		await new Promise((resolve) => setTimeout(resolve, 30));

		const before = editor.render(60);
		assert.ok(before.length > 3, `expected autocomplete rows for paddingX=${paddingX}`);
		decorateEditor(editor);
		const after = editor.render(60);

		assert.equal(after.length, before.length);
		assert.equal(after[0], before[0], "top border untouched");
		assert.match(plain(after[1]!), /^❯ \//, "prompt row prefixed");
		assert.equal(visibleWidth(after[1]!), 60, "prompt row keeps exact width");
		assert.equal(after[2], before[2], "bottom border untouched");
		assert.deepEqual(
			after.slice(3).map((row) => row.slice(2).trimEnd()),
			before.slice(3).map((row) => row.slice(paddingX).trimEnd()),
			"autocomplete content untouched inside the native gutter",
		);
		assert.match(plain(after[3]!), /→ context/, "first letter of selected command preserved");
		assert.match(plain(after[4]!), /help/, "first letter of unselected command preserved");
	}
});

test("decorated editor preserves pasted image paths 1:1 and aligns mouse clicks across paddingX values", () => {
	const editorTheme = {
		borderColor: (s: string) => s,
		selectList: {
			selectedPrefix: (s: string) => s,
			selectedText: (s: string) => s,
			description: (s: string) => s,
			scrollInfo: (s: string) => s,
			noMatch: (s: string) => s,
		},
	};
	const keybindings = { matches: () => false };
	const imagePath = "/var/folders/px/x_52bp3d05q_j6_xdrmqx77r0000gq/T/pi-clipboard-6c19f510-c89f-49d3-8dd0-cc6a4faec797.png";

	for (const paddingX of [0, 1, 2]) {
		const editor = new CustomEditor(
			{ terminal: { rows: 24, columns: 120 }, requestRender() {} } as never,
			editorTheme as never,
			keybindings as never,
			{ paddingX },
		);
		decorateEditor(editor);

		// Pasted clipboard image paths are never rewritten to `[image]` so display matches buffer 1:1.
		editor.setText(`${imagePath} hello`);
		const pathRendered = editor.render(120).map(plain).join("\n");
		assert.ok(pathRendered.includes(imagePath), `expected intact image path for paddingX=${paddingX}`);
		assert.ok(!pathRendered.includes("[image]"), "should not rewrite pasted image paths");

		// Clicking on character index 5 (`f` in `abcdefg`) lands the cursor on column 5 regardless of paddingX.
		editor.setText("abcdefg");
		const lines = editor.render(60);
		const textStart = plain(lines[1]!).indexOf("abcdefg");
		assert.ok(textStart >= 2, `prompt prefix precedes text for paddingX=${paddingX}`);
		editor.handleMouse({
			type: "click",
			button: "left",
			x: textStart + 5,
			y: 1,
			screenX: textStart + 5,
			screenY: 1,
			width: 60,
			height: lines.length,
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.equal(editor.getCursor().col, 5, `click landed on exact char for paddingX=${paddingX}`);
	}
});

test("editor factory tags the wrapped factory for pi-trans and preserves the chain", () => {
	const WRAPPED = Symbol.for("pi:wrapped-editor-factory");
	const base = () => new CustomEditor({ requestRender() {} } as never, {} as never, {} as never);
	const factory = createEditorFactory(base as never);
	assert.equal((factory as unknown as Record<symbol, unknown>)[WRAPPED], base);

	// Wrapping twice would double the prefix: idempotent through the editor marker.
	const editor = { render: () => ["a", "  text", "b"], invalidate() {} } as never;
	const once = decorateEditor(editor);
	decorateEditor(once);
	const out = (once as unknown as { render: (w: number) => string[] }).render(20);
	assert.deepEqual(out, ["a", "❯ text", "b"]);
});

test("parseDiff handles Pi's numbered rows, hunks, omissions, inline spans, and light/dark palettes", () => {
	const rows = parseDiff(["-12 const a = 1;", "+12 const a = 2;", "   ...", "@@ -1 +1 @@", " 13 tail", "   ..."].join("\n"));
	assert.deepEqual(
		rows.map((row) => [row.kind, row.lineNumber, row.content]),
		[
			["remove", 12, "const a = 1;"],
			["add", 12, "const a = 2;"],
			["omission", null, "…"],
			["meta", null, "@@ -1 +1 @@"],
			["context", 13, "tail"],
		],
	);
	assert.deepEqual(summarizeDiff(rows), { added: 1, removed: 1 });
	assert.equal(formatSummary({ added: 2, removed: 0 }), "2 added");
	assert.equal(formatSummary({ added: 0, removed: 0 }), undefined);

	// Word-level inline diff highlights only the changed token.
	const spans = computeInlineSpans("const count = 1;", "const count = 2;");
	assert.ok(spans);
	assert.deepEqual(spans.removed, [{ start: 14, end: 15 }]);
	assert.deepEqual(spans.added, [{ start: 14, end: 15 }]);

	// Palette adapts to light vs dark themes (high vs low background lightness).
	const darkPalette = resolveDiffPalette(themeSpy() as never);
	const lightTheme = {
		...themeSpy(),
		colors: {
			...themeSpy().colors,
			text: { kind: "rgb" as const, r: 40, g: 40, b: 38 },
		},
	};
	const lightPalette = resolveDiffPalette(lightTheme as never);
	assert.match(darkPalette.addRowBgAnsi, /^\x1b\[48;2;\d+;\d+;\d+m$/);
	assert.match(lightPalette.addRowBgAnsi, /^\x1b\[48;2;\d+;\d+;\d+m$/);
	assert.notEqual(darkPalette.addRowBgAnsi, lightPalette.addRowBgAnsi);

	const written = rowsForContent("one\ntwo\n");
	assert.deepEqual(
		written.map((row) => [row.kind, row.lineNumber]),
		[
			["add", 1],
			["add", 2],
		],
	);
});

test("tool cards restore 46be1b6 self-shell style across built-in, MCP, codemode, ask_user, and subagent tools", async () => {
	const { createToolRenderers } = await import("../src/tools.ts");
	const resolver = createToolRenderers();
	const theme = themeSpy();

	// Tools that already own `renderShell: "self"` stay untouched.
	const selfOwned = { renderShell: "self" as const };
	assert.equal(resolver("custom_self", () => selfOwned), selfOwned);

	// MCP tools get humanized Claude-style `renderShell: "self"` cards instead of raw fallback.
	const mcp = resolver("mcp__context7__query_docs", () => ({ renderShell: "default" as const }));
	assert.equal(mcp?.renderShell, "self");
	const mcpCall = plain(
		mcp!.renderCall!({ library: "react", query: "hooks" }, theme as never, { isPartial: false } as never).render(80).join("\n"),
	);
	assert.match(mcpCall, /✓ MCP Context7 Query Docs react · hooks/);

	// Edit card: overrides Pi's built-in `edit` even though Pi's built-in edit sets `renderShell: "self"`.
	const edit = resolver("edit", () => ({ renderShell: "self" as const }));
	assert.equal(edit?.renderShell, "self");
	assert.ok(edit?.renderCall && edit?.renderResult);
	const editCall = plain(
		edit!.renderCall!(
			{ path: "/repo/src/app.ts", edits: [{ oldText: "a", newText: "b" }] },
			theme as never,
			{ cwd: "/repo", isPartial: false } as never,
		).render(80).join("\n"),
	);
	assert.match(editCall, /✓ Edit src\/app\.ts/);

	const editResultRaw = edit!.renderResult!(
		{ details: { diff: "-12 const a = 1;\n+12 const a = 2;", patch: "" }, content: [] },
		{ expanded: false, isPartial: false },
		theme as never,
		{ args: { path: "/repo/src/app.ts", edits: [] }, isPartial: false } as never,
	).render(80).join("\n");
	assert.match(editResultRaw, /\x1b\[48;2;/, "diff rows carry soft tinted backgrounds");
	const editResult = plain(editResultRaw);
	assert.match(editResult, /⎿ \+1 -1/);
	assert.match(editResult, /12 ▌│ const a = 1;/);
	assert.match(editResult, /12 ▌│ const a = 2;/);

	// Bash card: live tail preview while running, collapsed summary + expanded Input/Output when settled.
	const bash = resolver("bash", () => undefined);
	const bashLive = plain(
		bash!.renderResult!(
			{ details: {}, content: [{ type: "text", text: "l1\nl2\nl3\nl4\nl5\nl6\nl7" }] },
			{ expanded: false, isPartial: true },
			theme as never,
			{ args: { command: "npm test" } } as never,
		).render(80).join("\n"),
	);
	assert.match(bashLive, /… \(2 earlier lines\)/);
	assert.match(bashLive, /l7/);

	const bashSettled = plain(
		bash!.renderResult!(
			{ details: {}, content: [{ type: "text", text: "line 1\nline 2" }] },
			{ expanded: false, isPartial: false },
			theme as never,
			{ args: { command: "ls" }, durationMs: 1200 } as never,
		).render(80).join("\n"),
	);
	assert.match(bashSettled, /⎿ 2 lines returned · 1\.2s/);

	const bashExpanded = plain(
		bash!.renderResult!(
			{ details: {}, content: [{ type: "text", text: "line 1\nline 2" }] },
			{ expanded: true, isPartial: false },
			theme as never,
			{ args: { command: "ls" }, durationMs: 420 } as never,
		).render(80).join("\n"),
	);
	assert.match(bashExpanded, /├ Input/);
	assert.match(bashExpanded, /└ Output · 420ms/);

	// Read card: `Read N lines`.
	const read = resolver("read", () => undefined);
	const readCall = plain(
		read!.renderCall!({ path: "/repo/src/a.ts", offset: 1, limit: 20 }, theme as never, { cwd: "/repo", isPartial: false } as never)
			.render(80)
			.join("\n"),
	);
	assert.match(readCall, /✓ Read src\/a\.ts \(offset=1, limit=20\)/);
	const readLines = plain(
		read!.renderResult!(
			{ details: {}, content: [{ type: "text", text: "a\nb\nc" }] },
			{ expanded: false, isPartial: false },
			theme as never,
			{ args: { path: "a.ts" } } as never,
		).render(80).join("\n"),
	);
	assert.match(readLines, /⎿ Read 3 lines/);

	// Ask User Q&A tree.
	const ask = resolver("ask_user", () => undefined);
	const askLines = plain(
		ask!.renderResult!(
			{
				details: {
					questions: [{ title: "Auth", options: [{ label: "OAuth" }, { label: "API key" }] }],
					answers: [{ selected: [0] }],
				},
				content: [],
			},
			{ expanded: false, isPartial: false },
			theme as never,
			{ args: { questions: [{}] } } as never,
		).render(80).join("\n"),
	);
	assert.match(askLines, /└ Auth → OAuth/);

	// Codemode nested call tree.
	const cm = resolver("codemode", () => undefined);
	const cmLines = plain(
		cm!.renderResult!(
			{
				details: {
					calls: [
						{ name: "read", args: { path: "src/a.ts" }, status: "ok", durationMs: 35 },
						{ name: "bash", args: { command: "npm test" }, status: "ok", durationMs: 1400 },
					],
				},
				content: [{ type: "text", text: "Script completed\nWall time 1.4s\nOutput:\nok" }],
			},
			{ expanded: false, isPartial: false },
			theme as never,
			{ args: { code: "await tools.read({})" } } as never,
		).render(80).join("\n"),
	);
	assert.match(cmLines, /├ ✓ Read src\/a\.ts/);
	assert.match(cmLines, /├ ✓ Bash npm test · 1\.4s/);
	assert.match(cmLines, /└ 1 line output/);

	// Subagent structured progress.
	const sub = resolver("subagent", () => undefined);
	const subLines = plain(
		sub!.renderResult!(
			{
				details: { status: "completed", toolUses: 4, durationMs: 6500 },
				content: [{ type: "text", text: "done" }],
			},
			{ expanded: false, isPartial: false },
			theme as never,
			{ args: { description: "inspect codebase" } } as never,
		).render(80).join("\n"),
	);
	assert.match(subLines, /⎿ Done · 4 tool uses · 6\.5s/);

	// Subagent call badges, steer preview, running trace tree (collapsed + expanded), and auto-background status.
	assert.deepEqual(
		toolCallSummary("subagent", {
			description: "audit",
			run_in_background: true,
			model: "haiku",
			thinking: "high",
			inherit_context: true,
		}),
		{ title: "Subagent", target: "audit", detail: " (background · haiku · high · forked)" },
	);
	assert.deepEqual(
		toolCallSummary("get_subagent_result", { id: "a1b2c3d4", wait: true }),
		{ title: "Subagent Result", target: "a1b2c3d4", detail: " (wait)" },
	);
	assert.deepEqual(
		toolCallSummary("steer_subagent", { id: "a1b2c3d4", message: "wrap up now" }),
		{ title: "Steer Subagent", target: "a1b2c3d4", detail: " · wrap up now" },
	);

	const runningSubDetails = {
		agentId: "a1b2c3d4",
		status: "running",
		toolUses: 3,
		durationMs: 14_000,
		model: "sonnet-4-5",
		activity: "bash",
		activityTarget: "npm test",
		recentTools: [
			{ name: "read", target: "src/index.ts", status: "done", durationMs: 120 },
			{ name: "bash", target: "npm test", status: "running", durationMs: 9000 },
		],
	};
	const runningCollapsed = plain(
		sub!.renderResult!(
			{ details: runningSubDetails, content: [{ type: "text", text: "Running…" }] },
			{ expanded: false, isPartial: true },
			theme as never,
			{ args: { description: "inspect codebase" } } as never,
		).render(90).join("\n"),
	);
	assert.match(runningCollapsed, /earlier tool call/);
	assert.match(runningCollapsed, /Read src\/index\.ts/);
	assert.match(runningCollapsed, /Bash npm test/);
	assert.match(runningCollapsed, /3 tool uses · 14\.0s/);

	const runningExpanded = plain(
		sub!.renderResult!(
			{ details: runningSubDetails, content: [{ type: "text", text: "Running…" }] },
			{ expanded: true, isPartial: true },
			theme as never,
			{ args: { description: "inspect codebase" } } as never,
		).render(90).join("\n"),
	);
	assert.match(runningExpanded, /Bash npm test/);
	assert.doesNotMatch(runningExpanded, /Pending…/);

	const movedToBg = plain(
		sub!.renderResult!(
			{
				details: {
					agentId: "a1b2c3d4",
					status: "background",
					backgroundReason: "user_message",
					activity: "bash",
					activityTarget: "npm test",
					toolUses: 2,
					durationMs: 12_000,
				},
				content: [{ type: "text", text: "Moved to background" }],
			},
			{ expanded: false, isPartial: false },
			theme as never,
			{ args: { description: "inspect codebase" } } as never,
		).render(100).join("\n"),
	);
	assert.match(movedToBg, /Moved to background · Bash npm test · 2 tool uses · 12\.0s · ID: a1b2c3d4/);

	const settledCollapsed = plain(
		sub!.renderResult!(
			{
				details: {
					agentId: "a1b2c3d4",
					status: "completed",
					model: "gemini-4-hydrogen",
					thinking: "high",
					toolUses: 2,
					durationMs: 5000,
					result: "Pure final reply only",
				},
				content: [
					{
						type: "text",
						text: 'Subagent a1b2c3d4 (inspect codebase) — completed, 2 tool uses · 5s\n\nPure final reply only\n\nTo continue this agent, call subagent with resume: "a1b2c3d4".',
					},
				],
			},
			{ expanded: false, isPartial: false },
			theme as never,
			{ args: { description: "inspect codebase" } } as never,
		).render(100).join("\n"),
	);
	assert.match(settledCollapsed, /^ ⎿ Done · 2 tool uses · 5\.0s · gemini-4-hydrogen · high/);
	assert.doesNotMatch(settledCollapsed, /Pure final reply only/);

	const settledExpanded = plain(
		sub!.renderResult!(
			{
				details: {
					agentId: "a1b2c3d4",
					status: "completed",
					model: "gemini-4-hydrogen",
					thinking: "high",
					toolUses: 2,
					durationMs: 5000,
					result: "Final answer body",
					recentTools: [{ name: "read", target: "src/index.ts", status: "done", durationMs: 250 }],
				},
				content: [
					{
						type: "text",
						text: 'Subagent a1b2c3d4 (inspect codebase) — completed, 2 tool uses · 5s\n\nFinal answer body\n\nTo continue this agent, call subagent with resume: "a1b2c3d4".',
					},
				],
			},
			{ expanded: true, isPartial: false },
			theme as never,
			{ args: { description: "inspect codebase" } } as never,
		).render(100).join("\n"),
	);
	assert.match(settledExpanded, /├ Tools/);
	assert.match(settledExpanded, /Read src\/index\.ts/);
	assert.match(settledExpanded, /└ Done · 2 tool uses · 5\.0s · gemini-4-hydrogen · high · a1b2c3d4/);
	assert.match(settledExpanded, /Final answer body/);
	assert.doesNotMatch(settledExpanded, /To continue this agent/);
	assert.doesNotMatch(settledExpanded, /Subagent a1b2c3d4 \(inspect codebase\)/);

	// Path & failure utilities.
	assert.equal(displayPath("/repo/src/deep/file.ts", "/repo"), "src/deep/file.ts");
	assert.match(truncatePathToWidth("src/very/long/nested/directory/file.ts", 22), /file\.ts$/);
	assert.equal(failureSummaryText("This operation was aborted"), "Operation aborted");
	assert.equal(formatToolDuration(65_000), "1m 5s");
});

test("background launches, stopped children and errors are not successful completions", async () => {
	initTheme();
	const { createToolRenderers } = await import("../src/tools.ts");
	const resolver = createToolRenderers();
	const hooks = installToolGrouping(() => true);
	hooks.setTheme(themeSpy() as never);
	try {
		const chat = new Container();
		for (const [name, status] of [
			["subagent", "background"],
			["subagent", "error"],
			["get_subagent_result", "running"],
			["get_subagent_result", "stopped"],
			["get_subagent_result", "completed"],
		] as const) {
			const tool = new ToolExecutionComponent(name, status, { description: status, id: "abc" }, {}, resolver(name, () => undefined) as never, { requestRender() {} } as never, "/repo");
			tool.updateResult({ content: [], isError: false, details: { agentId: "abc", status, error: status === "error" ? "offline" : undefined } } as never, false);
			const single = plain(tool.render(100).join("\n"));
			if (status === "background") assert.match(single, /Started in background.*abc/);
			if (status === "running") assert.match(single, /Working/);
			if (status === "stopped") assert.match(single, /Stopped/);
			if (status === "completed") assert.match(single, /Done/);
			if (status !== "completed") assert.doesNotMatch(single, /✓/);
			chat.addChild(tool);
		}
		const grouped = plain(chat.render(120).join("\n"));
		assert.match(grouped, /1 launched/);
		assert.match(grouped, /1 active/);
		assert.match(grouped, /Still running/);
		assert.match(grouped, /1 done/);
		assert.match(grouped, /1 stopped/);
		assert.match(grouped, /1 failed/);
		assert.match(grouped, /offline/);
	} finally {
		hooks.shutdown();
	}
});

test("tool grouping automatically folds consecutive non-diff tools into a minimalist Multiple Tools tree", async () => {
	initTheme();
	const { createToolRenderers } = await import("../src/tools.ts");
	const resolver = createToolRenderers();
	const theme = themeSpy();
	const hooks = installToolGrouping(() => true);
	hooks.setTheme(theme as never);

	try {
		const chat = new Container();
		const fakeUi = { requestRender() {} } as never;

		const makeTool = (name: string, args: Record<string, unknown>, result: Record<string, unknown>) => {
			const def = resolver(name, () => undefined);
			const comp = new ToolExecutionComponent(name, `id-${name}-${Math.random()}`, args, {}, def as never, fakeUi, "/repo");
			comp.updateResult(result as never, false);
			return comp;
		};

		const t1 = makeTool("read", { path: "/repo/src/a.ts" }, { content: [{ type: "text", text: "a\nb\nc" }], isError: false });
		const t2 = makeTool("bash", { command: "npm test" }, { content: [{ type: "text", text: "ok" }], isError: false, durationMs: 1200 });
		const emptyAssistant = new AssistantMessageComponent(undefined, false, undefined, "Thinking...", 1, []);
		const t3 = makeTool("read", { path: "/repo/src/b.ts" }, { content: [{ type: "text", text: "x\ny" }], isError: false });
		const editTool = makeTool(
			"edit",
			{ path: "/repo/src/a.ts", edits: [{ oldText: "a", newText: "b" }] },
			{ details: { diff: "-1 a\n+1 b" }, content: [], isError: false },
		);

		chat.addChild(t1);
		chat.addChild(new Spacer(1));
		chat.addChild(t2);
		chat.addChild(emptyAssistant);
		chat.addChild(t3);
		chat.addChild(editTool);

		// Consecutive non-diff tools (even across Spacer / empty AssistantMessageComponent) fold into one ToolGroupComponent;
		// edit stays standalone right after.
		const groups = chat.children.filter((c) => c instanceof ToolGroupComponent);
		assert.equal(groups.length, 1);
		assert.equal(groups[0]!.children.length, 3);
		assert.equal(chat.children.at(-1), editTool);

		const collapsed = plain(groups[0]!.render(100).join("\n"));
		assert.match(collapsed, /● Multiple Tools: 3 done · 1\.2s · Read×2, Bash×1 · click to expand/);
		assert.match(collapsed, /├ ✓ Read src\/a\.ts · 3 lines/);
		assert.match(collapsed, /├ ✓ Bash npm test · 1\.2s/);
		assert.match(collapsed, /└ ✓ Read src\/b\.ts · 2 lines/);

		// Clicking toggles expanded view natively.
		const click = (y: number) => groups[0]!.handleMouse({
			type: "click",
			button: "left",
			x: 2,
			y,
			screenX: 2,
			screenY: y,
			width: 100,
			height: 5,
			shift: false,
			alt: false,
			ctrl: false,
		});
		const render = () => plain(groups[0]!.render(100).join("\n"));
		assert.equal(click(3)?.handled, true);
		const partial = render();
		assert.match(partial, /└ Output/);
		assert.match(partial, /Read src\/a\.ts · 3 lines/);
		assert.match(partial, /Read src\/b\.ts · 2 lines/);
		// Clicking an expanded body row collapses that tool back.
		assert.equal(click(4)?.handled, true);
		assert.doesNotMatch(render(), /└ Output/);
		// Re-expand row 3 to verify multi-child toggling and group-header toggle.
		assert.equal(click(3)?.handled, true);
		const lastTitle = render().split("\n").findIndex((line) => line.includes("src/b.ts"));
		assert.ok(lastTitle > 4);
		assert.equal(click(lastTitle)?.handled, true);
		assert.equal(render().match(/└ Output/g)?.length, 2);
		click(3);
		assert.match(render(), /Bash npm test · 1\.2s/);
		assert.equal(render().match(/└ Output/g)?.length, 1);

		const clickResult = click(1);
		assert.equal(clickResult?.handled, true);
		assert.equal(clickResult?.target.component, groups[0]);
		assert.equal(groups[0]!.expanded, true);
		const expanded = plain(groups[0]!.render(100).join("\n"));
		assert.match(expanded, /click to collapse/);
		assert.match(expanded, /├ ✓ Read src\/a\.ts/);
		assert.ok(!expanded.includes("✓ ✓") && !expanded.includes("✓  ✓"), "no duplicate status icon");
		assert.match(expanded, /├ Input/);
		assert.match(expanded, /└ Output/);

		click(1);
		assert.equal(render(), collapsed);

		// Shutdown cleanly ungroups and restores original children.
		hooks.shutdown();
		assert.equal(chat.children.some((c) => c instanceof ToolGroupComponent), false);
		assert.ok(chat.children.includes(t1));
		assert.ok(chat.children.includes(t2));
		assert.ok(chat.children.includes(t3));
	} finally {
		hooks.shutdown();
	}
});

test("user turns use a quiet gutter prompt without a background slab or changing assistant Markdown", () => {
	initTheme();
	const theme = themeSpy();
	theme.bg = (_color, text) => `\x1b[48;5;236m${text}\x1b[49m`;
	const formatted = formatUserMessageLines(["hello world", "second line"], 1, 40, (t) => t);
	assert.deepEqual(formatted, [" ❯ hello world", "   second line"]);
	assert.deepEqual(formatUserMessageLines(["abcdefZ"], 1, 8, (t) => t), [" ❯ abcde", "   fZ"]);

	const hooks = installUserMessageStyle(() => true);
	hooks.setTheme(theme as never);
	try {
		const msg = new UserMessageComponent("first line\n\nsecond line", undefined, 1);
		const raw = msg.render(40);
		// Preserves OSC 133 prompt zone markers on first and last lines.
		assert.ok(raw[0]!.startsWith("\x1b]133;A\x07"));
		assert.ok(raw.at(-1)!.includes("\x1b]133;B\x07\x1b]133;C\x07"));
		// No extra blank padding rows.
		const clean = raw.map((l) => l.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*\x07)/g, "").trimEnd());
		assert.equal(clean[0], " ❯ first line");
		assert.equal(clean.at(-1), "   second line");
		assert.ok(!raw.some((l) => l.includes("\x1b[48;5;236m")), "no background fill slab");
		assert.ok(theme.calls.includes("dim"));
		assert.ok(!theme.calls.includes("accent"));
		const text = "abcdefghij中文Z";
		const message = new UserMessageComponent(text, undefined, 1);
		for (const width of [5, 9, 12, 18]) {
			const rows = message.render(width);
			assert.ok(rows.every((line) => visibleWidth(line) <= width));
			assert.equal(rows.map(stripTerminalSequences).map((row) => row.trim()).join("").replace(/^❯ /, ""), text);
		}
		const reply = new AssistantMessageComponent({ role: "assistant", content: [{ type: "text", text: "Answer" }] } as never);
		assert.ok(!reply.render(40).join("").includes("\x1b[48;5;236m"));
	} finally {
		hooks.shutdown();
	}
});

test("footer groups by question and degrades without cutting words", () => {
	const theme = themeSpy();
	const info = {
		cwd: "/Users/openmonday/projects/agent/pi-extensions",
		branch: "main",
		model: "claude-opus-5-5",
		thinkingLevel: "medium",
		statuses: [],
	};
	const stats = {
		input: 187,
		output: 153000,
		cacheRead: 13_000_000,
		cacheWrite: 874_000,
		cost: 2.986,
		contextUsed: 293_000,
		contextWindow: 1_000_000,
	};

	const wide = renderFooter(info, stats, 100, theme as never).map(plain);
	assert.equal(wide.length, 2);
	// Identity row: path, branch, model.
	assert.match(wide[0]!, /^~\/projects\/agent\/pi-extensions main\s+claude-opus-5-5 · medium$/);
	// Stats row: context usage, cost, cache hit rate — no token arrows or bar cells.
	assert.doesNotMatch(wide[1]!, /[↑↓▰▱]/);
	assert.match(wide[1]!, /^29\.3%\/1\.0M \$2\.99 cache 94%$/);

	// Mode statuses (`◆ code` / `◇ plan`) render with themed Nerd Font locks.
	const lockedTheme = themeSpy();
	assert.equal(plain(formatStatus("◆ code", lockedTheme as never)), " code");
	assert.deepEqual(lockedTheme.calls, ["accent", "muted"]);
	const unlockedTheme = themeSpy();
	assert.equal(plain(formatStatus("◇ plan", unlockedTheme as never)), " plan");
	assert.deepEqual(unlockedTheme.calls, ["dim", "muted"]);
	// Already-styled extension statuses pass through untouched; plain ones adopt muted theme color.
	const preStyled = "\u001b[36m⇄\u001b[39m\u001b[90m zh-Hans\u001b[39m";
	const passthroughTheme = themeSpy();
	assert.equal(formatStatus(preStyled, passthroughTheme as never), preStyled);
	assert.deepEqual(passthroughTheme.calls, []);
	const plainStatusTheme = themeSpy();
	assert.equal(plain(formatStatus("running tests", plainStatusTheme as never)), "running tests");
	assert.deepEqual(plainStatusTheme.calls, ["muted"]);

	const withMode = renderFooter({ ...info, statuses: [" code"] }, stats, 100, theme as never).map(plain);
	assert.match(withMode[1]!, /^29\.3%\/1\.0M \$2\.99 cache 94% + code$/);
	assert.equal(visibleWidth(withMode[1]!), 100);

	// Narrow: cost and cache drop before context usage and mode status.
	const narrow = renderFooter({ ...info, statuses: [" code"] }, stats, 22, theme as never).map(plain);
	assert.match(narrow[1]!, /^29\.3%\/1\.0M\s+ code$/);
	assert.doesNotMatch(narrow[1]!, /cache|\$2\.99/);

	const trans = { ...info, statuses: ["⇄ zh-Hans"] };
	assert.match(plain(renderFooter(trans, stats, 24, theme as never)[1]!), /⇄ zh-Hans/);
	assert.equal(plain(renderFooter(trans, stats, 2, theme as never)[1]!), "");
	assert.equal(plain(renderFooter(trans, stats, 3, theme as never)[1]!), "29%");
	for (let width = 1; width <= 80; width++) {
		assert.ok(visibleWidth(renderFooter(trans, stats, width, theme as never)[1]!) <= width);
	}
	assert.equal(plain(contextGauge(0, 272_000, theme as never)), "0%/272k");
	assert.equal(plain(contextGauge(4000, 1_000_000, theme as never)), "0.4%/1.0M");

	// A fresh session omits zero values instead of printing them.
	const fresh = renderFooter(
		{ ...info, branch: null },
		{ input: 120, output: 340, cacheRead: 0, cacheWrite: 0, cost: 0.004, contextUsed: 2600, contextWindow: 200_000 },
		100,
		theme as never,
	).map(plain);
	assert.match(fresh[1]!, /^1\.3%\/200k/);
	assert.doesNotMatch(fresh[1]!, /[↑↓▰▱]|cache/);

	assert.equal(shortenPath("/Users/openmonday/code", "/Users/openmonday"), "~/code");
	assert.equal(tailPath("~/projects/agent/pi-extensions", 20).startsWith("…"), true);
	assert.ok(tailPath("~/projects/agent/pi-extensions", 20).length <= 20);
	assert.equal(cacheHitRate({ ...stats, cacheRead: 0, cacheWrite: 0 }), null);
	assert.match(plain(contextGauge(950_000, 1_000_000, theme as never)), /95%/);
});

test("footer component refreshes model, thinking level, and context window immediately on startup", () => {
	const theme = themeSpy();
	let activeModel = { id: "claude-sonnet-4-5", contextWindow: 200_000 };
	let activeThinkingLevel = "high";
	const ctx = {
		cwd: "/Users/openmonday/projects/agent/pi-extensions",
		get model() {
			return activeModel;
		},
		get thinkingLevel() {
			return activeThinkingLevel;
		},
		getContextUsage() {
			return { tokens: 0, contextWindow: activeModel.contextWindow, percent: 0 };
		},
		sessionManager: {
			getBranch: () => [],
			getLeafId: () => null,
		},
	};
	const tui = { requestRender() {} };
	const footerData = {
		getGitBranch: () => "main",
		getExtensionStatuses: () => new Map<string, string>(),
		onBranchChange: () => () => {},
	};

	const footer = createFooterComponent(ctx as never, tui as never, theme as never, footerData as never);
	try {
		const initial = footer.render(100);
		assert.match(plain(initial[0]!), /claude-sonnet-4-5 · high$/);
		assert.match(plain(initial[1]!), /^0%\/200k$/);

		// Unchanged state hits the cache.
		assert.equal(footer.render(100), initial);

		// Switching model on startup (no messages sent, no footer.invalidate()) must immediately update.
		activeModel = { id: "claude-opus-4-6", contextWindow: 1_000_000 };
		const afterModelSwitch = footer.render(100);
		assert.match(plain(afterModelSwitch[0]!), /claude-opus-4-6 · high$/);
		assert.match(plain(afterModelSwitch[1]!), /^0%\/1\.0M$/);

		// Switching thinking level on startup must also immediately update.
		activeThinkingLevel = "medium";
		const afterThinkingSwitch = footer.render(100);
		assert.match(plain(afterThinkingSwitch[0]!), /claude-opus-4-6 · medium$/);

		// Explicit invalidation forces a fresh render even with identical inputs.
		footer.invalidate();
		const afterInvalidate = footer.render(100);
		assert.notEqual(afterInvalidate, afterThinkingSwitch);
	} finally {
		footer.dispose();
	}
});

test("summarizeUsage and /context helpers work off the public usage fields", () => {
	const totals = summarizeUsage([
		{ type: "message", message: { role: "assistant", usage: { input: 100, output: 50, cacheRead: 20, cacheWrite: 10, cost: { total: 0.02 } } } },
		{ type: "message", message: { role: "user", usage: { input: 999 } } },
		{ type: "message", message: { role: "assistant", usage: { input: 40, output: 30, cacheRead: 10, cost: { total: 0.01 } } } },
	]);
	assert.equal(totals.input, 140);
	assert.equal(totals.output, 80);
	assert.equal(totals.cacheRead, 30);
	assert.ok(Math.abs(totals.cost - 0.03) < 1e-9);

	assert.equal(contextHealth(30).label, "Plenty of room");
	assert.equal(contextHealth(96).label, "Nearly full");
	assert.equal(contextHealth(null).label, "Window unavailable");

	// Reported usage wins, but an implausibly small report falls back to the measured content.
	assert.equal(resolveUsedTokens({ tokens: 120 }, 10), 120);
	assert.equal(resolveUsedTokens({ tokens: 20 }, 100), 100);
	assert.equal(resolveUsedTokens(undefined, 42), 42);

	const ctx = {
		getSystemPromptOptions: () => ({ selectedTools: ["read"], contextFiles: [], skills: [] }),
		getSystemPrompt: () => "You are a helpful assistant.",
		sessionManager: {
			buildSessionProjection: () => ({
				entries: [
					{ sourceEntry: {}, messages: [{ role: "system", content: "You are a helpful assistant." }] },
					{ sourceEntry: {}, messages: [{ role: "user", content: "hello" }] },
				],
			}),
		},
	} as never;
	const parts = collectContextParts(ctx, [
		{ name: "read", description: "Read files", parameters: {} },
		{ name: "bash", description: "Run commands", parameters: {} },
	] as never);
	assert.equal(parts.length, 6);
	// The projection counts the system message; the tool definition of `read` is measured too.
	assert.ok((parts[0]?.tokens ?? 0) > 0, "system prompt tokens");
	assert.ok((parts[3]?.tokens ?? 0) > 0, "tool definition tokens");

	const report = formatContextReport(parts, 200_000, 25_000, "cache 80% hit", themeSpy() as never, 80).map(plain).join("\n");
	assert.match(report, /Context/);
	assert.match(report, /cache 80% hit/);
});

test("fullscreen tool groups route terminal clicks to the displayed title and preserve drag selection", async () => {
	initTheme();
	const { createToolRenderers } = await import("../src/tools.ts");
	const resolve = createToolRenderers();
	let input!: (data: string) => void;
	let output = "";
	const terminal = new Proxy({
		columns: 100, rows: 32, kittyProtocolActive: false,
		start(handler: typeof input) { input = handler; },
		stop() {}, write(data: string) { output += data; },
	}, { get: (target, key) => Reflect.get(target, key) ?? (() => {}) });
	const tui = new TuiAltScreen(terminal as never, false, undefined, { copyOnSelect: false });
	const hooks = installToolGrouping(() => true);
	const chat = new Container();
	try {
		// Other extensions can supply immutable components to any Container.
		const unrelated = new Container();
		unrelated.addChild(Object.freeze({ render: () => [], invalidate() {} }));
		unrelated.clear();
		for (const command of ["first", "second"]) {
			const def = resolve("bash", () => undefined);
			const tool = new ToolExecutionComponent("bash", command, { command }, {}, def as never, tui, "/repo");
			tool.updateResult({ content: [{ type: "text", text: `output-${command}` }], isError: false }, false);
			chat.addChild(tool);
		}
		tui.setLayoutRoot(new ScrollView(chat, { primary: true, follow: "end" }));
		tui.start();
		tui.renderNow(true);
		const group = chat.children[0] as ToolGroupComponent;
		const lines = () => group.render(100).map(plain);
		const click = (row: number) => {
			input(`\x1b[<0;8;${row}M`);
			input(`\x1b[<0;8;${row}m`);
			tui.renderNow(true);
		};
		input("\x1b[<35;8;4M");
		await new Promise(resolve => setTimeout(resolve, 60));
		assert.match(output, /▸/);
		assert.match(lines()[3]!, /▸ ✓ Bash second/);
		click(4);
		assert.match(lines()[3]!, /▾ ✓ Bash second/);
		input("\x1b[<35;8;5M");
		assert.doesNotMatch(lines().join("\n"), /[▸▾]/);
		assert.match(lines().join("\n"), /output-second/);
		assert.doesNotMatch(lines().join("\n"), /output-first/);
		click(2);
		assert.equal(group.expanded, true);
		click(lines().findIndex(line => line.includes("Bash second")) + 1);
		assert.match(lines().join("\n"), /output-first/);
		assert.doesNotMatch(lines().join("\n"), /output-second/);
		input("\x1b[<0;3;3M");
		input("\x1b[<32;10;3M");
		input("\x1b[<0;10;3m");
		assert.equal(tui.hasActiveSelection(), true);
		assert.match(lines().join("\n"), /output-first/);
		input("\x1b[<35;8;3M");
		assert.match(lines()[2]!, /▾/);
		input("\x1b[<35;8;32M"); // No leave event reaches the group.
		await new Promise(resolve => setTimeout(resolve, 1050));
		assert.doesNotMatch(lines()[2]!, /▾/);
		// Clicking an expanded body row inside a tool group collapses that child back.
		const outputRow = lines().findIndex((line) => line.includes("output-first")) + 1;
		assert.ok(outputRow > 0);
		click(outputRow);
		assert.doesNotMatch(lines().join("\n"), /output-first/);
	} finally {
		tui.stop();
		hooks.shutdown();
	}
});

test("clicking a long tool anchors scroll so it expands downward under the cursor", async () => {
	initTheme();
	const { createToolRenderers } = await import("../src/tools.ts");
	const resolve = createToolRenderers();
	let input!: (data: string) => void;
	const terminal = new Proxy(
		{
			columns: 100,
			rows: 22,
			kittyProtocolActive: false,
			start(handler: typeof input) {
				input = handler;
			},
			stop() {},
			write() {},
		},
		{ get: (target, key) => Reflect.get(target, key) ?? (() => {}) },
	);
	const tui = new TuiAltScreen(terminal as never, false, undefined, { copyOnSelect: false });
	const anchor = installAnchoredToolExpand();
	const hooks = installToolGrouping(() => true);
	const chat = new Container();
	try {
		// Fill above and a few trailing lines below so the tool sits near the lower half of the viewport.
		for (let i = 0; i < 18; i++) chat.addChild(new Spacer(1));
		const longOutput = Array.from({ length: 30 }, (_, i) => `line-${i + 1}`).join("\n");
		for (const command of ["short", "very-long"]) {
			const def = resolve("bash", () => undefined);
			const tool = new ToolExecutionComponent("bash", command, { command }, {}, def as never, tui, "/repo");
			tool.updateResult({ content: [{ type: "text", text: command === "very-long" ? longOutput : "ok" }], isError: false }, false);
			chat.addChild(tool);
		}
		for (let i = 0; i < 4; i++) chat.addChild(new Spacer(1));
		const scrollView = new ScrollView(chat, { primary: true, follow: "end" });
		tui.setLayoutRoot(scrollView);
		tui.start();
		tui.renderNow(true);

		const screenRowOf = (needle: string) => tui.getScreenLines().map(plain).findIndex((l) => l.includes(needle)) + 1;
		const beforeRow = screenRowOf("Bash very-long");
		assert.ok(beforeRow > 0);
		const beforeTop = scrollView.scrollTop;
		assert.equal(scrollView.isFollowingEnd, true);

		const click = (row: number) => {
			input(`\x1b[<0;8;${row}M`);
			input(`\x1b[<0;8;${row}m`);
			tui.renderNow(true);
		};

		// Expanding keeps the clicked title on the exact same screen row and opens downward.
		click(beforeRow);
		assert.equal(scrollView.scrollTop, beforeTop);
		assert.equal(screenRowOf("Bash very-long"), beforeRow);
		assert.equal(scrollView.isFollowingEnd, false);

		// Clicking an expanded body row collapses it back and re-engages bottom-following.
		const bodyRow = screenRowOf("Input");
		assert.ok(bodyRow > beforeRow);
		click(bodyRow);
		assert.equal(screenRowOf("Bash very-long"), beforeRow);
		assert.equal(scrollView.isFollowingEnd, true);

		// Standalone (non-grouped) tool also anchors on click-to-expand.
		const standaloneDef = resolve("edit", () => undefined);
		const standalone = new ToolExecutionComponent(
			"edit",
			"e1",
			{ path: "/repo/a.ts", edits: [{ oldText: "a", newText: longOutput }] },
			{},
			standaloneDef as never,
			tui,
			"/repo",
		);
		standalone.updateResult({ content: [{ type: "text", text: "ok" }], isError: false }, false);
		chat.addChild(standalone);
		for (let i = 0; i < 3; i++) chat.addChild(new Spacer(1));
		tui.renderNow(true);
		const editRow = screenRowOf("Edit a.ts");
		assert.ok(editRow > 0);
		const topBeforeEdit = scrollView.scrollTop;
		click(editRow);
		assert.equal(scrollView.scrollTop, topBeforeEdit);
		assert.equal(screenRowOf("Edit a.ts"), editRow);
	} finally {
		tui.stop();
		hooks.shutdown();
		anchor.shutdown();
	}
});

test("/reload groups historical Bash cards built before session_start and keeps grouping live calls", async () => {
	initTheme();
	const chat = new Container();
	const ctx = { hasUI: true, ui: { theme: themeSpy() } };
	const { pi, events, toolRenderers } = fakePi();
	piUi(pi, { header: false, footer: false, editorPrefix: false, userMessage: false });
	const resolve = toolRenderers[0] as ToolRendererResolver;
	const emit = (name: string) => {
		const handler = events.get(name)![0] as (event: unknown, context: unknown) => Promise<void>;
		return handler({ type: name, reason: "reload" }, ctx);
	};
	const addBash = (command: string) => {
		const tool = new ToolExecutionComponent("bash", command, { command }, {}, resolve("bash", () => undefined) as never,
			{ requestRender() {} } as never, "/repo");
		tool.updateResult({ content: [{ type: "text", text: "ok" }], isError: false }, false);
		chat.addChild(tool);
	};
	try {
		// InteractiveMode restores the transcript in beforeSessionStart on reload.
		addBash("first");
		chat.addChild(new AssistantMessageComponent(undefined, false, undefined, "", 1, []));
		addBash("second");
		await emit("session_start");
		const group = chat.children[0];
		assert.ok(group instanceof ToolGroupComponent);
		assert.equal(group.children.length, 2);
		addBash("third");
		assert.equal(group.children.length, 3);
		assert.match(plain(chat.render(100).join("\n")), /Bash: 3 done/);
	} finally {
		await emit("session_shutdown");
		setOptions(undefined);
	}
	assert.equal(chat.children.filter(child => child instanceof ToolExecutionComponent).length, 3);
});

test("/reload respects disabled grouping before restoring history", () => {
	const { pi, toolRenderers } = fakePi();
	const original = Container.prototype.addChild;
	Object.assign(pi, { getSettings: () => ({ "pi-ui": { toolGrouping: false } }) });
	try {
		piUi(pi);
		const resolve = toolRenderers[0] as ToolRendererResolver;
		assert.equal(resolve("bash", () => undefined)?.renderShell, "self");
		assert.equal(Container.prototype.addChild, original);
	} finally {
		setOptions(undefined);
	}
});
