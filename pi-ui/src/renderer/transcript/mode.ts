/**
 * Transcript viewer overlay: matches Claude Code's transcript view.
 *
 * When in on/compact mode, fullscreen, and the editor is focused, pressing the
 * "expand tool output" key (default ctrl+o) opens a full-screen overlay covering
 * chat, editor, and footer. The overlay holds focus and keys only scroll/navigate.
 *
 * The overlay bypasses chat-area rendering rules: it builds fresh copies of existing
 * chat components to render:
 * - Tool cards: new ToolExecutionComponent from original args/result, all expanded;
 * - Assistant replies: new AssistantMessageComponent from original message, full thinking;
 * - Everything else (user messages, notices, summaries): unaffected by expand, rendered directly;
 * - Compact round tail lines mounted in chat: skipped.
 * Copies carry a viewer scope marker (see transcript-scope) so compact folding,
 * grouping, single-expand collapsing, and line limits do not apply to them.
 * The chat area itself keeps all state untouched and restores cleanly on close.
 *
 * Pi reserves app.tools.expand so registerShortcut cannot bind it; intercept raw input
 * before it reaches the editor. Recognize only components Pi itself dispatches that key
 * to (editors with actionHandlers), and yield the key back to Pi when chat contains
 * expandable `!` / `!!` command output (Pi uses the same key for it).
 */

import {
	AssistantMessageComponent,
	BashExecutionComponent,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { config } from "../../config/config.ts";
import { walkComponentTree } from "../../utils/component-tree.ts";
import { keybindings, setInjectedKeybindings } from "../../utils/keybindings.ts";
import { isCompactRoundTail } from "../compact/mode.ts";
import { stripToolFrameMarkers } from "../mouse/packets.ts";
import { fullscreenLazyTui, getToolMouseTui } from "../mouse/scroll.ts";
import { ToolGroupComponent } from "../tool/grouping.ts";
import { expandShortcutText } from "../tool/names.ts";
import { markTranscriptComponent, withTranscriptScope } from "./scope.ts";

const EXPAND_ACTION = "app.tools.expand";
// Pi's BashExecutionComponent only shows `ctrl+o to expand` on its tail line when output
// exceeds preview lines and has finished; yield that key back to Pi then.
const BASH_PREVIEW_LINES = 20;
// Same overlap line count as Pi's tui.altScreen.pageUp/pageDown to keep context when paging.
const PAGE_SCROLL_OVERLAP = 4;
const WHEEL_LINES = 3;

type TranscriptUi = {
	onTerminalInput(handler: (data: string) => { consume?: boolean } | undefined): () => void;
	custom<T>(factory: (...args: any[]) => any, options?: any): Promise<T>;
};

type ScrollAction =
	| { kind: "lines"; lines: number }
	| { kind: "half"; direction: 1 | -1 }
	| { kind: "page"; direction: 1 | -1 }
	| { kind: "top" }
	| { kind: "bottom" }
	| { kind: "prompt"; direction: 1 | -1 };

const SCROLL_KEYS: Array<[string[], ScrollAction]> = [
	[["j", "down", "ctrl+n"], { kind: "lines", lines: 1 }],
	[["k", "up", "ctrl+p"], { kind: "lines", lines: -1 }],
	[["ctrl+d"], { kind: "half", direction: 1 }],
	[["ctrl+u"], { kind: "half", direction: -1 }],
	[["space", "ctrl+f", "pageDown"], { kind: "page", direction: 1 }],
	[["b", "ctrl+b", "shift+space", "pageUp"], { kind: "page", direction: -1 }],
	[["g", "home"], { kind: "top" }],
	[["shift+g", "end"], { kind: "bottom" }],
	[["}"], { kind: "prompt", direction: 1 }],
	[["{"], { kind: "prompt", direction: -1 }],
];

const EXIT_KEYS = ["escape", "q", "ctrl+c"];

function matchesAny(data: string, keys: string[]): boolean {
	return keys.some((key) => matchesKey(data, key as any));
}

export function transcriptScrollAction(data: string): ScrollAction | undefined {
	for (const [keys, action] of SCROLL_KEYS) {
		if (matchesAny(data, keys)) return action;
	}
	return undefined;
}

export function isTranscriptExitKey(data: string): boolean {
	return matchesAny(data, EXIT_KEYS) || keybindings().matches(data, EXPAND_ACTION);
}

// ---------------------------------------------------------------------------
// Clones
// ---------------------------------------------------------------------------

type TranscriptItem = { view: any; prompt: boolean };
type CloneEntry = { view: any; signature: unknown[] };

const clones = new WeakMap<object, CloneEntry>();

function sameSignature(left: unknown[], right: unknown[]): boolean {
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

function reuseOrClone(live: any, signature: unknown[], build: () => any): any {
	const cached = clones.get(live);
	if (cached && sameSignature(cached.signature, signature)) return cached.view;
	const view = withTranscriptScope(build);
	markTranscriptComponent(view);
	clones.set(live, { view, signature });
	return view;
}

function cloneTool(live: any): any {
	const signature = [
		live.args,
		live.result,
		live.isPartial,
		live.executionStarted,
		live.argsComplete,
	];
	return reuseOrClone(live, signature, () => {
		const view: any = new ToolExecutionComponent(
			live.toolName,
			live.toolCallId,
			live.args,
			{
				showImages: live.showImages,
				imageWidthCells: live.imageWidthCells,
				outputPad: live.outputPad,
			},
			live.toolDefinition,
			live.ui,
			live.cwd,
		);
		if (live.argsComplete) view.setArgsComplete();
		if (live.executionStarted) view.markExecutionStarted();
		if (live.result) view.updateResult(live.result, live.isPartial === true);
		view.setExpanded(true);
		return view;
	});
}

function cloneAssistant(live: any): any {
	const message = live.lastMessage;
	if (!message) return undefined;
	return reuseOrClone(live, [message, live.isStreaming], () => {
		const view: any = new AssistantMessageComponent(
			undefined,
			false,
			live.markdownTheme,
			live.hiddenThinkingLabel,
			live.outputPad,
			live.markdownTransformers,
		);
		view.updateContent(message, live.isStreaming === true);
		return view;
	});
}

/** Chat area (Pi's chatContainer): container directly holding assistant or user messages. */
export function findChatContainer(root: any): any {
	let found: any;
	walkComponentTree(root, (value: any) => {
		if (found) return false;
		const children = value?.children;
		if (
			Array.isArray(children) &&
			children.some(
				(child: any) =>
					child instanceof AssistantMessageComponent || child instanceof UserMessageComponent,
			)
		) {
			found = value;
			return false;
		}
		return undefined;
	});
	return found;
}

/** Build viewer items from current chat contents: clones for tools and assistant messages, originals for the rest. */
export function collectTranscriptItems(container: any): TranscriptItem[] {
	const items: TranscriptItem[] = [];
	const pushTool = (tool: any) => {
		if (tool instanceof ToolExecutionComponent)
			items.push({ view: cloneTool(tool), prompt: false });
	};
	for (const child of Array.isArray(container?.children) ? container.children : []) {
		if (isCompactRoundTail(child)) continue;
		if (child instanceof ToolGroupComponent) {
			for (const tool of child.children) pushTool(tool);
		} else if (child instanceof ToolExecutionComponent) {
			pushTool(child);
		} else if (child instanceof AssistantMessageComponent) {
			const view = cloneAssistant(child);
			if (view) items.push({ view, prompt: false });
		} else if (child && typeof child.render === "function") {
			items.push({ view: child, prompt: child instanceof UserMessageComponent });
		}
	}
	return items;
}

// ---------------------------------------------------------------------------
// Overlay
// ---------------------------------------------------------------------------

export type TranscriptViewOptions = {
	rows: () => number;
	items: () => TranscriptItem[];
	theme: any;
	close: () => void;
	focused: (view: object) => boolean;
	/** Body scrolled by delta lines (positive = down); bodyHeight is visible body rows. */
	scrolled?: (delta: number, bodyHeight: number) => void;
};

type ScreenPoint = { row: number; col: number; scrollView?: unknown };

/**
 * Keep Pi's screen selection aligned with the scrolled transcript body.
 *
 * When an overlay is open, Pi stores selection in screen coordinates (without scrollView)
 * and copies from screen text. After scrolling delta rows, shift selection up by delta rows
 * so highlight and copied text stay on the original content; if either end scrolls outside
 * the body area, clear the selection to avoid copying unrelated lines.
 */
export function followScreenSelection(tui: any, delta: number, bodyHeight: number): void {
	if (!tui || delta === 0) return;
	const anchor: ScreenPoint | undefined = tui.selectionAnchor;
	const focus: ScreenPoint | undefined = tui.selectionFocus;
	if (!anchor || !focus || anchor.scrollView || focus.scrollView) return;
	const move = (point: ScreenPoint): ScreenPoint => ({ ...point, row: point.row - delta });
	const nextAnchor = move(anchor);
	const nextFocus = move(focus);
	const inside = (point: ScreenPoint) => point.row >= 0 && point.row < bodyHeight;
	if (!inside(nextAnchor) || !inside(nextFocus)) {
		tui.resetTextSelection?.();
		return;
	}
	tui.selectionAnchor = nextAnchor;
	tui.selectionFocus = nextFocus;
	const range = tui.selectionInitialRange;
	if (range?.start && range?.end) {
		tui.selectionInitialRange = { start: move(range.start), end: move(range.end) };
	}
	// Double/triple clicks accumulate by coordinate: since content moved, don't chain with the prior click.
	tui.lastClick = undefined;
}

export class TranscriptView {
	private scrollTop = 0;
	private followEnd = true;
	private bodyHeight = 1;
	private totalLines = 0;
	private promptRows: number[] = [];
	private hadFocus = false;
	private closed = false;
	/** Scroll position rendered in the previous frame: notify selection follow when changed. */
	private renderedScrollTop: number | undefined;

	private readonly options: TranscriptViewOptions;

	constructor(options: TranscriptViewOptions) {
		this.options = options;
	}

	private maxScroll(): number {
		return Math.max(0, this.totalLines - this.bodyHeight);
	}

	private scrollTo(row: number): void {
		this.scrollTop = Math.max(0, Math.min(this.maxScroll(), row));
		this.followEnd = this.scrollTop >= this.maxScroll();
	}

	private scrollBy(lines: number): void {
		this.scrollTo(this.scrollTop + lines);
	}

	private apply(action: ScrollAction): void {
		switch (action.kind) {
			case "lines":
				this.scrollBy(action.lines);
				break;
			case "half":
				this.scrollBy(action.direction * Math.max(1, Math.floor(this.bodyHeight / 2)));
				break;
			case "page":
				this.scrollBy(action.direction * Math.max(1, this.bodyHeight - PAGE_SCROLL_OVERLAP));
				break;
			case "top":
				this.scrollTo(0);
				break;
			case "bottom":
				this.scrollTo(this.maxScroll());
				break;
			case "prompt": {
				const target =
					action.direction > 0
						? this.promptRows.find((row) => row > this.scrollTop)
						: this.promptRows.findLast((row) => row < this.scrollTop);
				if (target !== undefined) this.scrollTo(target);
				break;
			}
		}
	}

	private close(): void {
		if (this.closed) return;
		this.closed = true;
		this.options.close();
	}

	handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		if (isTranscriptExitKey(data)) {
			this.close();
			return;
		}
		const action = transcriptScrollAction(data);
		if (action) this.apply(action);
		// Ignore all other keys: the viewer never edits the input box.
	}

	/**
	 * Handle wheel events only. Pass press/drag/release through so Pi's overlay screen-text
	 * selection, double-click word select, and copy continue working normally.
	 */
	handleMouse(event: any): { handled: boolean } | undefined {
		if (event?.type !== "wheel") return undefined;
		const delta = Number(event.wheelDelta) || 0;
		if (delta !== 0) this.scrollBy(Math.sign(delta) * WHEEL_LINES);
		return { handled: true };
	}

	render(width: number): string[] {
		// Yield if another UI (prompt, permission dialog, etc.) took focus.
		if (this.options.focused(this)) this.hadFocus = true;
		else if (this.hadFocus) queueMicrotask(() => this.close());

		// Bottom two rows: one blank separator line above the hint line.
		const rows = Math.max(3, this.options.rows());
		this.bodyHeight = rows - 2;
		const lines: string[] = [];
		const promptRows: number[] = [];
		withTranscriptScope(() => {
			for (const item of this.options.items()) {
				if (item.prompt) promptRows.push(lines.length);
				for (const line of item.view.render(width)) lines.push(stripToolFrameMarkers(line));
			}
		});
		this.totalLines = lines.length;
		this.promptRows = promptRows;
		if (this.followEnd) this.scrollTop = this.maxScroll();
		else this.scrollTop = Math.min(this.scrollTop, this.maxScroll());
		// Keys, wheel, and follow-end all update scrollTop; settle once at render time.
		if (this.renderedScrollTop !== undefined && this.renderedScrollTop !== this.scrollTop) {
			this.options.scrolled?.(this.scrollTop - this.renderedScrollTop, this.bodyHeight);
		}
		this.renderedScrollTop = this.scrollTop;

		const body = lines.slice(this.scrollTop, this.scrollTop + this.bodyHeight);
		while (body.length < this.bodyHeight) body.push("");
		return [...body, "", this.hintLine(width)];
	}

	private hintLine(width: number): string {
		const theme = this.options.theme;
		const dim = (text: string) => (typeof theme?.fg === "function" ? theme.fg("dim", text) : text);
		const position =
			this.totalLines > this.bodyHeight
				? ` (${Math.min(100, Math.round(((this.scrollTop + this.bodyHeight) / this.totalLines) * 100))}%)`
				: "";
		// When narrow, truncate on the right: keep position and exit hint first.
		return truncateToWidth(
			dim(
				`  Showing detailed transcript${position} · esc/q to exit · ${expandShortcutText()} to toggle · j/k scroll`,
			),
			width,
		);
	}

	invalidate(): void {}
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

let ui: TranscriptUi | undefined;
let unsubscribe: (() => void) | undefined;
let open = false;
let closeOpen: (() => void) | undefined;

/** Whether the transcript viewer overlay is currently open. */
export function isTranscriptModeActive(): boolean {
	return open;
}

/** Components Pi dispatches the expand key to: default editor and CustomEditor subclasses. */
function editorFocused(tui: any): boolean {
	const handlers = tui?.focusedComponent?.actionHandlers;
	return handlers instanceof Map && handlers.has(EXPAND_ACTION);
}

function canOpen(tui: any): boolean {
	return (
		config.mode !== "off" &&
		fullscreenLazyTui(tui) &&
		tui.hasOverlay?.() !== true &&
		editorFocused(tui)
	);
}

/** Whether chat contains long `!` / `!!` command output, which uses the same expand key. */
function hasExpandableBashOutput(root: any): boolean {
	let found = false;
	walkComponentTree(root, (value: any) => {
		if (found) return false;
		if (!(value instanceof BashExecutionComponent)) return undefined;
		const component = value as any;
		if (component.status === "running") return undefined;
		const output = typeof component.getOutput === "function" ? component.getOutput() : "";
		if (String(output ?? "").split("\n").length > BASH_PREVIEW_LINES) found = true;
		return undefined;
	});
	return found;
}

function openTranscript(): void {
	if (!ui || open) return;
	open = true;
	void ui
		.custom<void>(
			(tui: any, theme: any, injectedKeybindings: unknown, done: () => void) => {
				setInjectedKeybindings(injectedKeybindings);
				closeOpen = done;
				return new TranscriptView({
					rows: () => Number(tui?.terminal?.rows) || 24,
					items: () => collectTranscriptItems(findChatContainer(getToolMouseTui() ?? tui)),
					theme,
					close: done,
					focused: (view) => tui?.focusedComponent === view,
					scrolled: (delta, bodyHeight) => followScreenSelection(tui, delta, bodyHeight),
				});
			},
			{
				overlay: true,
				overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 },
			},
		)
		.finally(() => {
			open = false;
			closeOpen = undefined;
		});
}

function handleInput(data: string): { consume?: boolean } | undefined {
	if (open) return undefined;
	if (!keybindings().matches(data, EXPAND_ACTION)) return undefined;
	const tui = getToolMouseTui();
	if (!canOpen(tui)) return undefined;
	// Consume key release events without opening or letting Pi handle them again.
	if (isKeyRelease(data)) return { consume: true };
	// Yield key back to Pi when expandable ! output exists so it can toggle command output.
	if (hasExpandableBashOutput(tui)) return undefined;
	openTranscript();
	return { consume: true };
}

/** Install expand-key interception; tears down any prior installation first. */
export function installTranscriptMode(ctx: any): void {
	teardownTranscriptMode();
	if (ctx?.mode !== "tui" || !ctx?.hasUI) return;
	const candidate = ctx.ui as TranscriptUi | undefined;
	if (typeof candidate?.onTerminalInput !== "function" || typeof candidate.custom !== "function")
		return;
	ui = candidate;
	unsubscribe = candidate.onTerminalInput(handleInput);
}

export function teardownTranscriptMode(): void {
	closeOpen?.();
	unsubscribe?.();
	unsubscribe = undefined;
	ui = undefined;
}
