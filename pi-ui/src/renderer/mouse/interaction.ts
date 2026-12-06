import { ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import {
	toolContentBox,
	tuiPreviousLines,
	tuiTerminalSize,
	tuiViewportTop,
} from "../../compat/pi-internals.ts";
import { ThinkingPreviewBlock } from "../../feature/thinking/compact.ts";
import { hasActiveTextPreview, showTextPreview } from "../../feature/context.ts";
import { isLazyProxyTui } from "../../utils/fullscreen-detect.ts";
import {
	patchRegistry,
	TOOL_GROUPING_PARENT_KEY,
	TOOL_MOUSE_OWNER_KEY,
} from "../../utils/patch-keys.ts";
import {
	isCompactAssistantComponent,
	markCompactRoundToolExpanded,
	setHoveredCompactAssistant,
} from "../compact/mode.ts";
import { isRichDiffComponent } from "../tool/diff/diff-renderer.ts";
import { ToolGroupComponent } from "../tool/grouping.ts";
import { isCollapseHintLine, setToolTuiFullscreen } from "../tool/names.ts";
import {
	type ExpandedToolIoView,
	getActiveIoViewFrame,
	type IoViewFrameState,
	isExpandedToolIoView,
	setActiveIoViewFrame,
	type ToolIoSection,
} from "../tool/tool-io.ts";
import {
	applyFullscreenHover,
	cachedFullscreenComponentAtRow,
	type FullscreenHoverTarget,
	setHoveredMessageDisplay,
	setHoveredThinking,
	setHoveredToolCallId,
	setHoveredToolGroup,
	setHoveredToolIo,
	sharedToolHoverState,
} from "./hover.ts";
import {
	collapsedHintHitbox,
	collectFullscreenToolCards,
	componentAtLocalRow,
	fullscreenContentWidth,
	fullscreenLeafAt,
	HINT_HITBOX_PAD_COLS,
	isMessageCard,
	isOsc8LinkColumn,
	isScrollbarColumnAt,
} from "./layout.ts";
import {
	collectToolComponents,
	extractToolFramePlacements,
	type FrameToolPlacement,
	isSgrIdleMotion,
	isSgrLeftPress,
	isSgrLeftRelease,
	isToolExecutionComponent,
	parseSgrMousePackets,
	type SgrMousePacket,
	stripTerminalSequences,
	stripTerminalSequencesPreservingLayout,
	toolFrameMarker,
} from "./packets.ts";
import {
	dockScrollButtonActive,
	fullscreenLazyTui,
	getScrollButtonVisible,
	getScrollButtonWidget,
	getToolMouseTui,
	hideScrollButton,
	isFullscreenAtBottom,
	renderScrollButton,
	resetScrollButtonState,
	restoreNativeScrollIndicatorText,
	restoreOfficialScrollToEnd,
	scheduleScrollButtonSync,
	setScrollButtonHovered,
	setScrollButtonVisible,
	setScrollButtonWidget,
	setToolMouseTui,
	syncOfficialScrollToEnd,
	toolMouseInteractionActive,
	updateScrollButtonFromInput,
} from "./scroll.ts";
import {
	handleStickyPromptClick,
	resetStickyPromptState,
	stickyBarHit,
	updateStickyPromptHover,
} from "./sticky-prompt.ts";

type FrameToolRender = {
	component: any;
	lineCount: number;
	contentBoxLines: number;
};

type InteractionRegion = {
	kind:
		| "collapsed-hint"
		| "collapse-hint"
		| "expanded-card"
		| "show-more"
		| "show-all"
		| "scroll-bottom";
	row: number;
	startCol: number;
	endCol: number;
	component?: any;
	view?: ExpandedToolIoView;
	section?: ToolIoSection;
};

type InteractionFrame = { regions: InteractionRegion[] };

const TOOL_MOUSE_WIDGET_KEY = "ccstyle-tool-mouse";
const TOOL_MOUSE_MOTION_ENABLE = "\x1b[?1003h\x1b[?1006h";
const TOOL_MOUSE_MOTION_DISABLE = "\x1b[?1003l";
const FULLSCREEN_MOTION_ENABLED = Symbol("ccstyle.fullscreen-motion-enabled");
const DEFAULT_TOOL_MOUSE_OWNER = {};
export const TOOL_MOUSE_DISABLE = "\x1b[?1006l\x1b[?1003l\x1b[?1000l";

let toolMouseUi: any = null;
let toolMouseInputUnsubscribe: (() => void) | null = null;
let toolMouseRenderPatchTui: any = null;
let toolMouseRenderPatchOriginal: ((...args: any[]) => any) | null = null;
let toolMouseRenderPatchWrapper: ((...args: any[]) => any) | null = null;
let toolMouseRenderPatchState: { active: boolean } | null = null;
let toolMouseRawWrite: ((data: string) => unknown) | null = null;
let toolMouseInstallationOwner: object | null = null;
let fullscreenMotionTerminal: any = null;
let ownsFullscreenMotion = false;
let sessionRenderTimer: ReturnType<typeof setTimeout> | null = null;
let latestInteractionFrame: InteractionFrame = { regions: [] };

/** Summary markers used by Pi and ccstyle; unlike the trailing hint, these survive truncation. */
const COLLAPSED_TOOL_SUMMARY = /^\s*(?:⎿|└|●|✓|✗|…|\.\.\.)/;

function interactionRegionAt(packet: SgrMousePacket): InteractionRegion | null {
	const matches = latestInteractionFrame.regions.filter(
		(region) =>
			region.row === packet.row && packet.col >= region.startCol && packet.col <= region.endCol,
	);
	return (
		matches.find((region) => region.kind === "show-more") ??
		matches.find((region) => region.kind === "show-all") ??
		matches.find((region) => region.kind === "scroll-bottom") ??
		matches.find((region) => region.kind === "collapsed-hint") ??
		matches.find((region) => region.kind === "collapse-hint") ??
		matches.find((region) => region.kind === "expanded-card") ??
		null
	);
}

function tryOpenToolIoShowMore(region: InteractionRegion): boolean {
	const ioView = region.view;
	const section = region.section;
	if (!ioView || !section) return false;
	const ui = toolMouseUi;
	if (!ui || typeof ui.custom !== "function") {
		ui?.notify?.("Full preview requires TUI custom UI", "warning");
		return true;
	}
	const title = section === "input" ? "Tool Input" : "Tool Output";
	const content = section === "input" ? ioView.getInputBody() : ioView.getOutputBody();
	// Wrap in a code fence when the entire section is code so the Markdown preview modal highlights it.
	const fence = section === "input" ? ioView.getInputCodeFence() : undefined;
	const preview = fence ? `\`\`\`${fence.language}\n${fence.code}\n\`\`\`` : content;
	void showTextPreview({ ui }, title, preview || "(empty)");
	return true;
}

function updateToolSummaryHover(tui: any, packet: SgrMousePacket): void {
	if (!isSgrIdleMotion(packet)) return;
	const region = interactionRegionAt(packet);
	const nextScrollButtonHovered = region?.kind === "scroll-bottom";
	const scrollButtonChanged = setScrollButtonHovered(nextScrollButtonHovered);
	const component = region?.component;
	const nextToolCallId = region?.kind === "collapsed-hint" ? (component?.toolCallId ?? null) : null;
	// Groups highlight only on the hint text (every row of an expanded card is expanded-card, not hint).
	const nextGroup =
		(region?.kind === "collapsed-hint" || region?.kind === "collapse-hint") &&
		component instanceof ToolGroupComponent
			? component
			: null;
	const nextIoView = region?.kind === "show-more" ? (region.view ?? null) : null;
	const nextIoSection = region?.kind === "show-more" ? (region.section ?? null) : null;
	const changed = nextToolCallId !== sharedToolHoverState().toolCallId;
	setHoveredToolCallId(nextToolCallId);
	if (
		scrollButtonChanged ||
		setHoveredToolIo(nextIoView, nextIoSection) ||
		setHoveredToolGroup(nextGroup) ||
		changed
	)
		tui.requestRender?.();
}

/** Single-click detection: press and release on the same cell (renderer click condition), with tolerances. */
const COLLAPSE_CLICK_MOVE_TOLERANCE = 1;
const COLLAPSE_CLICK_MAX_MS = 600;
/** Brief suppression window so official click doesn't re-toggle an inner tool card right after we collapse our outer card. */
const SUPPRESS_OFFICIAL_CARD_CLICK_MS = 300;
/** Official fullscreen focus-out sequence: forwarding to original handler clears selection anchor (see tui-alt-screen). */
const FULLSCREEN_FOCUS_OUT = "\x1b[O";

let pendingCollapsePress: {
	card: any;
	/** Innermost hit component: used to arm the official click suppression window when an inner tool row is hit. */
	component: any;
	col: number;
	row: number;
	at: number;
} | null = null;
let suppressOfficialCardClickUntil = 0;

function clearPendingCollapsePress(): void {
	pendingCollapsePress = null;
}

/** Dragging with button held or wheel scrolling beyond jitter tolerance cancels a pending click. */
function clearPendingCollapsePressOnMove(packet: SgrMousePacket): void {
	const press = pendingCollapsePress;
	if (!press) return;
	if ((packet.code & 64) !== 0) {
		pendingCollapsePress = null;
		return;
	}
	if (Math.abs(packet.col - press.col) <= COLLAPSE_CLICK_MOVE_TOLERANCE) {
		if (Math.abs(packet.row - press.row) <= COLLAPSE_CLICK_MOVE_TOLERANCE) return;
	}
	pendingCollapsePress = null;
}

function clearHoverState(): void {
	setHoveredToolCallId(null);
	setHoveredToolGroup(null);
	setHoveredThinking(null);
	setHoveredMessageDisplay(null);
	setHoveredToolIo(null, null);
	setHoveredCompactAssistant(null);
}

/** Collapse an expanded card (group.setExpanded propagates to inner tools). */
function collapseExpandedCard(tui: any, card: any): void {
	card.setExpanded(false);
	clearHoverState();
	card.invalidate?.();
	tui?.requestRender?.();
}

function rememberCollapsePress(card: any, component: any, packet: SgrMousePacket): void {
	pendingCollapsePress = { card, component, col: packet.col, row: packet.row, at: Date.now() };
}

/**
 * Resolve on release: collapse only on a complete click (press and release on the same cell),
 * leaving drag-selection expanded. Official and extension cards settle uniformly here: in fullscreen,
 * a resolved release is consumed so official doesn't synthesize a click (synthetic clicks require exact
 * press/release coords; 1-cell jitter skips it, or toggles the just-collapsed card back / hits another MouseRegion).
 */
function resolveCollapsePress(tui: any, packet: SgrMousePacket): any {
	const press = pendingCollapsePress;
	pendingCollapsePress = null;
	if (!press || packet.final !== "m") return undefined;
	if (Math.abs(packet.col - press.col) > COLLAPSE_CLICK_MOVE_TOLERANCE) return undefined;
	if (Math.abs(packet.row - press.row) > COLLAPSE_CLICK_MOVE_TOLERANCE) return undefined;
	if (Date.now() - press.at > COLLAPSE_CLICK_MAX_MS) return undefined;
	const card = press.card;
	if (
		(card instanceof ToolGroupComponent || isCompactAssistantComponent(card)) &&
		press.component !== card
	) {
		// Click landed on an inner tool row: official click would toggle it again on the same click; suppress it.
		suppressOfficialCardClickUntil = Date.now() + SUPPRESS_OFFICIAL_CARD_CLICK_MS;
	}
	collapseExpandedCard(tui, card);
	// Return collapsed card so fullscreen caller consumes this release and clears official press/selection state.
	return card;
}

function toggleToolAtMouseClick(tui: any, packet: SgrMousePacket): boolean {
	const region = interactionRegionAt(packet);
	if (!region) return false;
	if (region.kind === "scroll-bottom") return false;
	if (region.kind === "show-more") return tryOpenToolIoShowMore(region);
	if (region.kind === "show-all") {
		const result = region.component?.resultRendererComponent;
		if (result?.showAll?.()) {
			region.component.invalidate?.();
			tui.requestRender?.();
		}
		return true;
	}
	const component = region.component;
	if (!component) return false;
	if (region.kind === "expanded-card" || region.kind === "collapse-hint") {
		// Regular mode has no official synthetic click: record press and resolve collapse on release.
		rememberCollapsePress(component, component, packet);
		return true;
	}
	component.setExpanded(true);
	clearPendingCollapsePress();
	setHoveredToolCallId(null);
	setHoveredToolGroup(null);
	setHoveredToolIo(null, null);
	component.invalidate?.();
	tui.requestRender?.();
	return true;
}

function officialFullscreenHasAllMotion(): boolean {
	const term = process.env.TERM?.toLowerCase() ?? "";
	return !(
		process.env.TMUX !== undefined ||
		process.env.ZELLIJ !== undefined ||
		process.env.STY !== undefined ||
		term.startsWith("tmux") ||
		term.startsWith("screen")
	);
}

/**
 * Hover relies on DECSET 1003. Official fullscreen enables only 1002 under multiplexers,
 * so the extension enables 1003 on each real renderer (Symbol writes through lazy Proxy to the current instance).
 */
function ensureFullscreenToolMouseMotion(tui: any): void {
	setToolTuiFullscreen(fullscreenLazyTui(tui));
	if (!fullscreenLazyTui(tui)) {
		releaseFullscreenToolMouseMotion(tui);
		return;
	}
	if (
		!toolMouseInteractionActive() ||
		tui.mouseEnabled === false ||
		tui.altScreenActive === false ||
		tui[FULLSCREEN_MOTION_ENABLED]
	) {
		return;
	}
	try {
		tui.terminal?.write?.(TOOL_MOUSE_MOTION_ENABLE);
		tui[FULLSCREEN_MOTION_ENABLED] = true;
		fullscreenMotionTerminal = tui.terminal;
		ownsFullscreenMotion = !officialFullscreenHasAllMotion();
	} catch {
		// Renderer may be switching or terminal already closed.
	}
}

function releaseFullscreenToolMouseMotion(tui?: any): void {
	try {
		if (tui?.[FULLSCREEN_MOTION_ENABLED]) tui[FULLSCREEN_MOTION_ENABLED] = false;
	} catch {
		// Lazy Proxy may have switched to another renderer.
	}
	const terminal = fullscreenMotionTerminal;
	const shouldDisable = ownsFullscreenMotion;
	fullscreenMotionTerminal = null;
	ownsFullscreenMotion = false;
	try {
		if (shouldDisable) terminal?.write?.(TOOL_MOUSE_MOTION_DISABLE);
	} catch {
		// Renderer may be switching or terminal already closed.
	}
}

const FULLSCREEN_VIEWPORT_PATCH = Symbol("ccstyle.fullscreen-viewport-patch");

/**
 * Which rows of a collapsed card act as expand triggers. Result renderers with
 * isCollapsedHintLine (diff/ask/codemode) decide for themselves, with localRow forwarded verbatim;
 * native cards without it (grep/find/ls/read/bash/fallback) match the native expand-hint suffix —
 * pi wraps the whole result area in a MouseRegion so body lines (including paths) would otherwise
 * expand on official click; restrict triggers to the hint lines.
 * localRow is the row index inside component.render (frame marker / layout localRow).
 */
function isCollapsedHintRow(component: any, finalLine: string, localRow?: number): boolean {
	const result = component?.resultRendererComponent;
	if (typeof result?.isCollapsedHintLine === "function") {
		return result.isCollapsedHintLine(finalLine, localRow);
	}
	return isNativeExpandHintLine(finalLine);
}

/** Native collapsed card expand-hint suffix: `(... N more lines, ctrl+o to expand)` or trailing `to show more`. */
function isNativeExpandHintLine(line: string): boolean {
	return /(\([^()]*\/(?: click| to expand)\)|(?:[\w/+]+\s+)?to (?:expand|show more)\)?)\s*$/.test(
		stripTerminalSequencesPreservingLayout(line),
	);
}

/** Expanded large-diff `click to render all` row; returns the component with showAll() on hit. */
function richDiffShowAllTarget(component: any, line: string): any | null {
	const result = component?.resultRendererComponent;
	if (!isRichDiffComponent(result) || typeof result.showAll !== "function") return null;
	if (typeof result.isCapped === "function" && !result.isCapped()) return null;
	const plain = stripTerminalSequencesPreservingLayout(line);
	if (typeof result.isCollapsedHintLine === "function" && !result.isCollapsedHintLine(plain)) {
		return null;
	}
	return result;
}

/**
 * Since pi 0.87, tool result areas carry a MouseRegion where left-clicking anywhere calls setExpanded.
 * Components declaring expand hints (diff remainder, etc.) and native cards (hint on last preview line)
 * only allow clicks on hint lines and swallow others so body text doesn't expand; hintless single-line
 * summary cards keep official whole-row behavior.
 */
function blocksOfficialCardToggle(component: any, event: any): boolean {
	if (event?.type !== "click" || event.button !== "left" || component?.expanded) return false;
	const lines = component.render?.(Math.max(1, Math.floor(Number(event.width) || 0)));
	const row = event.y;
	const line = Array.isArray(lines) ? lines[row] : undefined;
	if (typeof line !== "string") return false;
	return !isCollapsedHintRow(component, line, row);
}

/**
 * Official fullscreen tool-card click: collapsed hint clicks expand (single-expand:
 * collapses other tool cards first); expanded cards pass press to official and collapse
 * on release if pointer stayed in place (official cards via guard; thinking/group/compact
 * settled by extension); drag-selection stays expanded; truncated-header show-more opens
 * full preview; jump-to-bottom button calls scrollToBottom.
 * Scrollbar column, OSC8 link segments, non-tool areas, and collapsed body lines pass to official.
 */
function handleFullscreenToolClick(tui: any, packet: SgrMousePacket): boolean {
	const layout = tui.currentLayout;
	if (!layout?.root) return false;
	// Official event coordinates are 0-based; SGR packets are 1-based.
	const x = packet.col - 1;
	const y = packet.row - 1;
	if (isScrollbarColumnAt(layout, x)) return false;
	const hit = fullscreenLeafAt(layout, x, y);
	if (!hit) return false;
	const width = Math.max(1, Number(tui.terminal?.columns) || 80);
	// Layout tree renders content at scroll's contentWidth (width - 1 when scrollbar is visible);
	// row hit-testing must use the same width or line-wrap differences misalign component rows.
	const contentWidth = fullscreenContentWidth(hit.box, width);
	const target = componentAtLocalRow(hit.box.component, hit.localRow, contentWidth);
	if (!target) return false;
	const component = target.component;
	// Hit inside compact expanded panel: owner is the panel, so both collapse target and press tracking
	// belong to the panel, and release on inner tool rows is settled uniformly by the extension.
	const card = target.group ?? target.owner ?? component;
	const pressComponent = target.owner ?? component;
	// Jump-to-bottom button: match by component reference rather than rendered line cache.
	if (getScrollButtonVisible() && component === getScrollButtonWidget()) {
		tui.scrollToBottom?.();
		hideScrollButton(tui);
		return true;
	}
	const line = hit.box.lines?.[hit.localRow];
	// On lines with links, exclude only the link span: clicking the link passes to official, rest of line still expands.
	if (typeof line !== "string" || isOsc8LinkColumn(line, packet.col)) return false;
	const isTool = isToolExecutionComponent(component);
	const isGroup = component instanceof ToolGroupComponent;
	const isAssistant = isCompactAssistantComponent(component);
	const isThinking = component instanceof ThinkingPreviewBlock;
	const isMessage = isMessageCard(component);
	if (!isTool && !isGroup && !isAssistant && !isThinking && !isMessage) return false;
	if (!component.expanded) {
		// When collapsed, only the hint button text expands — never turn same-row body or padding into click targets.
		// Exception: thinking in document mode is clickable across the whole block (the 2 collapsed lines are narrow).
		const hint = collapsedHintHitbox(line, HINT_HITBOX_PAD_COLS);
		const onHint = isThinking
			? true
			: Boolean(
					hint &&
						packet.col >= hint.startCol &&
						packet.col <= hint.endCol &&
						isCollapsedHintRow(component, line, hit.localRow),
				);
		if (!onHint) {
			// Non-hint area inside an expanded panel (tool header/summary row, thinking preview body): single-click collapses the whole panel.
			if (target.owner) rememberCollapsePress(target.owner, target.owner, packet);
			return false;
		}
		// single-expand: collapse other expanded tool cards/groups before expanding.
		const others: any[] = [];
		collectFullscreenToolCards(hit.box.component, others);
		for (const other of others) {
			if (other !== component && other.expanded) {
				// When expanding thinking/tool inside a round card, the outer compact card is its container — do not collapse it.
				// When the panel is mounted on a summary line, anchor and summary share the outer card; clicking inner tools must not collapse it.
				// Summary line, anchor, and other messages in the same round share the outer panel; collapsing any closes the whole block.
				if ((isThinking || isTool) && isSameExpandedRound(other, target.owner)) continue;
				other.setExpanded(false);
				other.invalidate?.();
			}
		}
		// When expanding a tool inside a round card, let compact's forced collapse allow it (no-op outside rounds).
		if (isTool) markCompactRoundToolExpanded(component);
		if (isAssistant) {
			// compact summary line snapshots viewport before expand (to restore follow on collapse), so expand before disabling follow;
			// reversing the order would snapshot "unfollowed" and fail to hand back official follow on collapse.
			component.setExpanded(true);
			keepViewportOnExpand(tui, hit);
		} else {
			keepViewportOnExpand(tui, hit);
			component.setExpanded(true);
		}
		clearPendingCollapsePress();
	} else {
		// Expanded large-diff render-all hint: lift safety cap without collapsing.
		if (isTool) {
			const rich = richDiffShowAllTarget(component, line);
			if (rich) {
				rich.showAll();
				clearPendingCollapsePress();
				setHoveredToolCallId(null);
				setHoveredToolGroup(null);
				setHoveredThinking(null);
				setHoveredMessageDisplay(null);
				setHoveredToolIo(null, null);
				setHoveredCompactAssistant(null);
				component.invalidate?.();
				tui.requestRender?.();
				return true;
			}
		}
		// Regular tool truncated header show-more: open full preview without collapsing.
		const view = isTool ? component.resultRendererComponent : null;
		if (isExpandedToolIoView(view)) {
			const plain = stripTerminalSequencesPreservingLayout(line);
			const section = view.matchShowMoreLine(plain);
			if (section) {
				clearPendingCollapsePress();
				const box = view.showMoreHitbox(plain);
				return tryOpenToolIoShowMore({
					kind: "show-more",
					row: 0,
					startCol: box?.startCol ?? 1,
					endCol: box?.endCol ?? 1,
					component,
					view,
					section,
				});
			}
		}
		// Pass everything else to official: selection, OSC8 links, and official press registration go to renderer.
		// Complete clicks collapse on release (release is consumed so official never synthesizes click).
		rememberCollapsePress(card, pressComponent, packet);
		return false;
	}
	// Clear hover highlight after click. Invalidate only the clicked component (or its group),
	// never the owner panel — invalidating the panel re-runs updateContent and recreates thinking instances.
	setHoveredToolCallId(null);
	setHoveredToolGroup(null);
	setHoveredThinking(null);
	setHoveredMessageDisplay(null);
	setHoveredToolIo(null, null);
	setHoveredCompactAssistant(null);
	(target.group ?? component).invalidate?.();
	tui.requestRender?.();
	return true;
}

/** Whether the hit component and outer card belong to the same compact round panel. */
function isSameExpandedRound(other: any, owner: any): boolean {
	if (!owner || !isCompactAssistantComponent(other)) return false;
	const anchor = owner.roundAnchor ?? owner;
	return other === owner || other === anchor || other.roundAnchor === anchor;
}

/**
 * Position of the clicked row in the scroll viewport: viewport-relative row and height.
 * Returns null if unreadable from layout tree. Leaves lack scrollView; viewport is the nearest scroll ancestor.
 */
function clickedRowInViewport(
	hit: { box: any; localRow: number } | null | undefined,
): { y: number; height: number } | null {
	if (!hit?.box) return null;
	let scrollBox: any = null;
	for (let current = hit.box; current; current = current.parent) {
		if (current.scrollView) {
			scrollBox = current;
			break;
		}
	}
	const rect = scrollBox?.rect;
	const height = Number(rect?.height);
	const rowY = Number(hit.box.rect?.y);
	if (!rect || !(height > 0) || !Number.isFinite(rowY)) return null;
	return { y: rowY + hit.localRow - Number(rect.y), height };
}

/**
 * Viewport behavior on in-place expand. When transcript follows bottom, taller content
 * pulls the viewport to the bottom and pushes the clicked row and outer panel off-screen:
 * disable follow before expanding so the clicked row stays put.
 * Compact summary lines use this too (their expand path calls this after setExpanded, see call site).
 *
 * Exception: if the clicked row is already in the lower half of the viewport, there is not enough
 * space below it — freezing would push all expanded content off-screen (common near the bottom input box).
 * In that position, keep following so new content scrolls up into view.
 */
function keepViewportOnExpand(tui: any, hit?: { box: any; localRow: number } | null): void {
	const view = tui.getPrimaryScrollView?.();
	if (typeof view?.scrollTo !== "function" || typeof view.scrollTop !== "number") return;
	const spot = clickedRowInViewport(hit);
	if (spot && isFullscreenAtBottom(tui) && spot.y >= spot.height / 2) return;
	view.scrollTo(view.scrollTop, { disableFollow: true });
	// Detached from bottom follow: dock mode shows the jump-to-bottom button so new output remains reachable.
	if (view.isFollowingEnd === false && dockScrollButtonActive()) setScrollButtonVisible(true);
}

/**
 * Fullscreen mouse hover: collapsed card [click to show more] hint,
 * expanded card truncated-header show-more, jump-to-bottom button.
 * Motion is never consumed so the official chain runs as normal.
 *
 * Same-cell skip: wheel/drag storms emit repeated events on the same cell where layout walk
 * results are identical; skip early (hover state unchanged, `applyFullscreenHover` wouldn't repaint anyway).
 */
let lastFullscreenHoverCell: { col: number; row: number; layout: unknown } | null = null;

function handleFullscreenToolHover(tui: any, packet: SgrMousePacket): void {
	if (!isSgrIdleMotion(packet)) return;
	const layout = tui.currentLayout;
	if (!layout?.root) return;
	if (
		lastFullscreenHoverCell?.col === packet.col &&
		lastFullscreenHoverCell?.row === packet.row &&
		lastFullscreenHoverCell?.layout === layout
	) {
		return;
	}
	lastFullscreenHoverCell = { col: packet.col, row: packet.row, layout };
	const x = packet.col - 1;
	const y = packet.row - 1;
	let target: FullscreenHoverTarget | null = null;
	const hit = fullscreenLeafAt(layout, x, y);
	if (hit) {
		const line = hit.box.lines?.[hit.localRow];
		// Jump-to-bottom button: match by rendered line text + column range (zero component-tree overhead).
		const buttonMatch =
			typeof line === "string" && getScrollButtonVisible()
				? /(?:Jump to latest|\d+ new messages?) ↓/u.exec(
						stripTerminalSequencesPreservingLayout(line),
					)
				: null;
		if (buttonMatch?.index !== undefined) {
			const idx = buttonMatch.index;
			if (x >= idx && x <= idx + buttonMatch[0].length - 1) {
				target = { kind: "button" };
			}
		} else if (typeof line === "string" && !isOsc8LinkColumn(line, packet.col)) {
			const width = Math.max(1, Number(tui.terminal?.columns) || 80);
			const contentWidth = fullscreenContentWidth(hit.box, width);
			// Share the exact hit-testing algorithm with click handling so hover segments don't drift from the real tree.
			const componentHit = cachedFullscreenComponentAtRow(
				layout,
				hit.box.component,
				hit.localRow,
				contentWidth,
			);
			const component = componentHit?.component;
			const hintBox = collapsedHintHitbox(line, HINT_HITBOX_PAD_COLS);
			const overHint = Boolean(
				hintBox && packet.col >= hintBox.startCol && packet.col <= hintBox.endCol,
			);
			if (component instanceof ToolGroupComponent) {
				if (overHint) target = { kind: "group", component };
			} else if (component instanceof ThinkingPreviewBlock) {
				// Thinking doc is clickable across the whole block: neither collapsed nor expanded requires hitting the hint text.
				target = { kind: "thinking", component };
			} else if (isToolExecutionComponent(component)) {
				let view: ExpandedToolIoView | null = null;
				let section: ToolIoSection | null = null;
				if (component.expanded) {
					const resultView = component.resultRendererComponent;
					if (isExpandedToolIoView(resultView)) {
						view = resultView;
						const plain = stripTerminalSequencesPreservingLayout(line);
						const candidate = view.matchShowMoreLine(plain);
						if (candidate) {
							const box = view.showMoreHitbox(plain);
							if (box && x + 1 >= box.startCol && x + 1 <= box.endCol) {
								section = candidate;
							}
						}
					}
					target = { kind: "tool", component, view, section };
				} else if (overHint) {
					target = { kind: "tool", component, view, section };
				}
			} else if (isCompactAssistantComponent(component)) {
				// Compact summary line: highlight only hint text when collapsed. Expanded panels have no hover style,
				// so don't highlight blank panel rows or every pointer move triggers an extra re-layout frame.
				if (!component.expanded && overHint) target = { kind: "assistant", component };
			} else if (isMessageCard(component)) {
				if (overHint) target = { kind: "message", component };
			}
		}
	}
	applyFullscreenHover(tui, target);
}

/** Layout missing, or focused overlay isn't in last frame's list yet: these rects aren't valid for hit-testing. */
function overlayLayoutsCurrent(tui: any): boolean {
	const layouts = tui?.renderedOverlayLayouts;
	if (!Array.isArray(layouts) || layouts.length === 0) return false;
	if (typeof tui.isOverlayFocused === "function" && tui.isOverlayFocused()) {
		const focused = tui.focusedComponent;
		if (focused && !layouts.some((layout: any) => layout?.entry?.component === focused))
			return false;
	}
	return true;
}

/**
 * Whether a mouse packet (1-based screen coords) falls inside any rendered overlay rect.
 * renderedOverlayLayouts comes from the same source as official dispatchMouseToOverlay: visible overlays from last frame.
 */
function packetInsideOverlay(tui: any, packet: SgrMousePacket): boolean {
	const layouts = tui?.renderedOverlayLayouts;
	if (!Array.isArray(layouts)) return false;
	const x = packet.col - 1;
	const y = packet.row - 1;
	for (const layout of layouts) {
		if (
			x >= layout.col &&
			x < layout.col + layout.width &&
			y >= layout.row &&
			y < layout.row + layout.height
		)
			return true;
	}
	return false;
}

/** Native indicator takes priority over tool cards; sticky bar covering it retains its click priority. */
function packetOnNativeIndicator(tui: any, packet: SgrMousePacket): boolean {
	const rect = tui.scrollToEndIndicatorRect;
	return Boolean(
		rect &&
			packet.row - 1 === rect.row &&
			packet.col - 1 >= rect.column &&
			packet.col - 1 < rect.column + rect.width &&
			!stickyBarHit(tui, packet),
	);
}

/**
 * Instance-level wrap of TuiAltScreen.handleViewportInput (lazy Proxy safe):
 * fetches original from prototype (bypassing proxy function wrapping) and installs wrapper
 * as an instance own property (found by constructor arrow dynamic lookup). Only consumes
 * tool-card left clicks in fullscreen with no overlay; passes everything else through to
 * official selection/scrollbar/URL/keyboard chains.
 */
function patchFullscreenViewportInput(tui: any): void {
	if (tui[FULLSCREEN_VIEWPORT_PATCH] || !isLazyProxyTui(tui)) return;
	const proto = Object.getPrototypeOf(tui);
	const original = proto?.handleViewportInput;
	if (typeof original !== "function") return;
	tui[FULLSCREEN_VIEWPORT_PATCH] = true;
	tui.handleViewportInput = function (this: any, data: string) {
		if (toolMouseInteractionActive() && tui.mode === "fullscreen") {
			// Sync jump-to-bottom button visibility after scroll inputs (wheel/pageUp/end, etc.);
			// official viewport consumes keyboard events so extension listeners can't compensate.
			scheduleScrollButtonSync(tui, data);
			const packets = parseSgrMousePackets(data);
			// When an overlay (text preview / context modal, real overlays) is visible: packets inside
			// overlay rects pass through via packetInsideOverlay to dispatchMouseToOverlay -> overlay.handleMouse;
			// packets outside still go to extension collapse/expand/hover. Both paths stay independent.
			if (packets) {
				const nativePacket = packets.find((packet) => packetOnNativeIndicator(tui, packet));
				if (nativePacket) {
					clearPendingCollapsePress();
					applyFullscreenHover(tui, null);
					updateStickyPromptHover(tui, nativePacket);
					return Reflect.apply(original, this, [data]);
				}
				// Layout not ready or still from previous frame: don't intercept clicks as tool expands. Return undefined
				// so the focused overlay's handleInput gets raw SGR; the official chain also depends on this layout and would consume/hit transcript.
				if (tui.hasOverlay?.() && !overlayLayoutsCurrent(tui)) return undefined;
				const overlayPackets = tui.hasOverlay?.()
					? packets.filter((packet) => packetInsideOverlay(tui, packet))
					: undefined;
				const insideOverlay = (packet: SgrMousePacket) => overlayPackets?.includes(packet) === true;
				for (const packet of packets) {
					if (insideOverlay(packet)) continue;
					if (isSgrLeftRelease(packet)) {
						// Resolve click-to-collapse: consume release on success so official won't synthesize click
						// (official click requires exact press/release coords and would toggle the just-collapsed card back or hit another MouseRegion).
						if (resolveCollapsePress(tui, packet) !== undefined) {
							// Collapsing reflows layout: official still holds the press target and selection anchor;
							// send FOCUS_OUT to clear them cleanly so stale coords don't mis-select or fire click.
							try {
								Reflect.apply(original, this, [FULLSCREEN_FOCUS_OUT]);
							} catch {
								/* older versions lack selection state */
							}
							return { consume: true };
						}
					} else if (!isSgrLeftPress(packet) && !isSgrIdleMotion(packet))
						clearPendingCollapsePressOnMove(packet);
					if (isSgrLeftPress(packet) && handleStickyPromptClick(tui, packet)) {
						return { consume: true };
					}
					if (isSgrLeftPress(packet) && handleFullscreenToolClick(tui, packet)) {
						return { consume: true };
					}
					// Only idle motion updates hover; left-drag (text selection) passes to official selection to avoid per-pixel hit-test + redraw.
					if (isSgrIdleMotion(packet)) {
						// Skip tool hover when sticky bar is hit: at most one highlight per row.
						if (updateStickyPromptHover(tui, packet)) applyFullscreenHover(tui, null);
						else handleFullscreenToolHover(tui, packet);
					}
				}
			}
		}
		return Reflect.apply(original, this, [data]);
	};
}

export function restoreFullscreenViewportInput(tui: any): void {
	if (!tui?.[FULLSCREEN_VIEWPORT_PATCH]) return;
	const proto = Object.getPrototypeOf(tui);
	if (typeof proto?.handleViewportInput === "function") {
		tui.handleViewportInput = proto.handleViewportInput;
	}
	tui[FULLSCREEN_VIEWPORT_PATCH] = false;
}

/** Reinstall viewport wrapper when switching off -> on/compact (restores click/hover after restore). */
export function ensureFullscreenViewportInput(tui: any): void {
	patchFullscreenViewportInput(tui);
}

function restoreToolMouseRenderPatch(): void {
	if (toolMouseRenderPatchState) toolMouseRenderPatchState.active = false;
	if (
		toolMouseRenderPatchTui &&
		toolMouseRenderPatchOriginal &&
		toolMouseRenderPatchTui.doRender === toolMouseRenderPatchWrapper
	) {
		toolMouseRenderPatchTui.doRender = toolMouseRenderPatchOriginal;
	}
	toolMouseRenderPatchTui = null;
	toolMouseRenderPatchOriginal = null;
	toolMouseRenderPatchWrapper = null;
	toolMouseRenderPatchState = null;
	toolMouseRawWrite = null;
	latestInteractionFrame = { regions: [] };
}

function buildInteractionFrame(
	tui: any,
	renderedTools: FrameToolRender[],
	placements: FrameToolPlacement[],
): InteractionFrame {
	const { columns: width, rows: visibleRows } = tuiTerminalSize(tui);
	// native: full buffer; map with the post-doRender previousViewportTop.
	const lineIndexToScreenRow = (lineIndex: number) => lineIndex - tuiViewportTop(tui) + 1;
	const regions: InteractionRegion[] = [];
	const renderedByComponent = new Map<any, FrameToolRender>();
	for (const rendered of renderedTools) renderedByComponent.set(rendered.component, rendered);
	const placementsByComponent = new Map<any, FrameToolPlacement[]>();
	for (const placement of placements) {
		const list = placementsByComponent.get(placement.component) ?? [];
		list.push(placement);
		placementsByComponent.set(placement.component, list);
	}
	for (const [component, componentPlacements] of placementsByComponent) {
		const rendered = renderedByComponent.get(component);
		if (!rendered) continue;
		for (const placement of componentPlacements) {
			const finalRow = lineIndexToScreenRow(placement.lineIndex);
			if (finalRow < 1 || finalRow > visibleRows) continue;
			// Hit columns come from the final painted line (parent may prefix/transform).
			const line = placement.finalLine;
			if (!component.expanded) {
				const box = collapsedHintHitbox(line, HINT_HITBOX_PAD_COLS);
				if (
					box &&
					COLLAPSED_TOOL_SUMMARY.test(stripTerminalSequences(line)) &&
					isCollapsedHintRow(component, line, placement.componentRow)
				) {
					regions.push({ kind: "collapsed-hint", row: finalRow, ...box, component });
				}
				continue;
			}
			if (placement.view && placement.section) {
				const plain = stripTerminalSequencesPreservingLayout(line);
				const box = placement.view.showMoreHitbox(plain);
				if (box) {
					regions.push({
						kind: "show-more",
						row: finalRow,
						...box,
						component,
						view: placement.view,
						section: placement.section,
					});
				}
			}
		}
		if (!component.expanded) continue;
		let cardStart = 0;
		if (!(component instanceof ToolGroupComponent)) {
			const box = toolContentBox(component);
			const children = component.children;
			if (!box || !Array.isArray(children) || !children.includes(box)) {
				continue;
			}
			if (!rendered.contentBoxLines) continue;
			cardStart = Math.max(0, rendered.lineCount - rendered.contentBoxLines);
		}
		for (const placement of componentPlacements) {
			if (placement.componentRow < cardStart) continue;
			const finalRow = lineIndexToScreenRow(placement.lineIndex);
			if (finalRow >= 1 && finalRow <= visibleRows) {
				// Expanded large-diff render-all hint: offer secondary click only on this row.
				const rich = richDiffShowAllTarget(component, placement.finalLine);
				if (rich) {
					const box = collapsedHintHitbox(placement.finalLine, HINT_HITBOX_PAD_COLS);
					regions.push({
						kind: "show-all",
						row: finalRow,
						startCol: box?.startCol ?? 1,
						endCol: box?.endCol ?? width,
						component,
					});
					continue;
				}
				// Expanded ↑ Collapse hint gets its own hover region; clicking anywhere still collapses the whole card.
				const hintBox = collapsedHintHitbox(placement.finalLine);
				if (hintBox && isCollapseHintLine(stripTerminalSequences(placement.finalLine))) {
					regions.push({ kind: "collapse-hint", row: finalRow, ...hintBox, component });
				}
				regions.push({
					kind: "expanded-card",
					row: finalRow,
					startCol: 1,
					endCol: width,
					component,
				});
			}
		}
	}
	return { regions };
}

/**
 * Temporarily wrap render on outermost tools/components to inject zero-width markers; returns restore list.
 * Callers must invoke restoreRenderOverride immediately after (scoped to a single render pass).
 */
function wrapToolRendersForFrame(
	outermost: any[],
	renderedTools: FrameToolRender[],
	idToComponent: Map<number, any>,
): Array<{ target: any; descriptor?: PropertyDescriptor }> {
	const restores: Array<{ target: any; descriptor?: PropertyDescriptor }> = [];
	let nextId = 0;
	try {
		for (const component of outermost) {
			const originalRender = component.render;
			if (typeof originalRender !== "function") continue;
			const id = nextId++;
			idToComponent.set(id, component);
			const wrappedRender = function (this: any, ...renderArgs: any[]) {
				let contentBoxLines = 0;
				const box = toolContentBox(component);
				const children = component.children;
				let boxRestore: { target: any; descriptor?: PropertyDescriptor } | undefined;
				if (
					box &&
					Array.isArray(children) &&
					children.includes(box) &&
					typeof box.render === "function"
				) {
					const boxOriginal = box.render;
					const boxWrapped = function (this: any, ...boxArgs: any[]) {
						const boxLines = Reflect.apply(boxOriginal, this, boxArgs);
						if (Array.isArray(boxLines)) contentBoxLines = boxLines.length;
						return boxLines;
					};
					const boxDescriptor = defineRenderOverride(box, boxWrapped);
					if (boxDescriptor !== undefined || box.render === boxWrapped) {
						boxRestore = { target: box, descriptor: boxDescriptor };
					}
				}
				try {
					const lines = Reflect.apply(originalRender, this, renderArgs);
					if (!Array.isArray(lines)) return lines;
					renderedTools.push({
						component,
						lineCount: lines.length,
						contentBoxLines,
					});
					return lines.map((line, row) => `${line}${toolFrameMarker(id, row)}`);
				} finally {
					if (boxRestore) restoreRenderOverride(boxRestore.target, boxRestore.descriptor);
				}
			};
			const descriptor = defineRenderOverride(component, wrappedRender);
			if (descriptor !== undefined || component.render === wrappedRender) {
				restores.push({ target: component, descriptor });
			}
		}
		return restores;
	} catch (error) {
		for (const { target, descriptor } of restores.reverse()) {
			restoreRenderOverride(target, descriptor);
		}
		throw error;
	}
}

function defineRenderOverride(
	target: any,
	wrapped: (...args: any[]) => any,
): PropertyDescriptor | undefined {
	const descriptor = Object.getOwnPropertyDescriptor(target, "render");
	try {
		Object.defineProperty(
			target,
			"render",
			descriptor && "value" in descriptor
				? { ...descriptor, value: wrapped }
				: {
						configurable: true,
						enumerable: descriptor?.enumerable ?? false,
						writable: true,
						value: wrapped,
					},
		);
		return descriptor;
	} catch {
		return undefined;
	}
}

function restoreRenderOverride(target: any, descriptor: PropertyDescriptor | undefined): void {
	try {
		if (descriptor) Object.defineProperty(target, "render", descriptor);
		else delete target.render;
	} catch {
		// Keep restoring siblings after a hostile descriptor change.
	}
}

function patchToolMouseMotionAfterRender(tui: any): void {
	// Same tui is not enough: footer/compositor rebuild may replace doRender under us.
	if (
		toolMouseRenderPatchTui === tui &&
		toolMouseRenderPatchState?.active &&
		tui.doRender === toolMouseRenderPatchWrapper
	) {
		return;
	}
	// 0.84+ lazy Proxy: capturing doRender resolves to the wrapper itself (infinite recursion); skip.
	if (isLazyProxyTui(tui)) return;
	restoreToolMouseRenderPatch();
	const original = tui?.doRender;
	const terminal = tui?.terminal;
	const rawWrite = typeof terminal?.write === "function" ? terminal.write : undefined;
	if (typeof original !== "function") return;

	toolMouseRawWrite = rawWrite ? (data) => Reflect.apply(rawWrite, terminal, [data]) : null;
	const patchState = { active: true };
	const wrapper = function (this: any, ...args: any[]) {
		if (!patchState.active) return Reflect.apply(original, this, args);
		const renderedTools: FrameToolRender[] = [];
		const idToComponent = new Map<number, any>();
		const frame: IoViewFrameState = {
			viewIds: new Map(),
			idToView: new Map(),
			nextId: 0,
		};
		const outermost: any[] = [];
		collectToolComponents(this, outermost);
		const restores = wrapToolRendersForFrame(outermost, renderedTools, idToComponent);
		let placements: FrameToolPlacement[] = [];
		const originalTuiRender = typeof this.render === "function" ? this.render : null;
		let tuiRenderDescriptor: PropertyDescriptor | undefined;
		let sawTuiRender = false;
		if (originalTuiRender) {
			const wrappedTuiRender = function (this: any, ...renderArgs: any[]) {
				const lines = Reflect.apply(originalTuiRender, this, renderArgs);
				if (!Array.isArray(lines)) return lines;
				sawTuiRender = true;
				const extracted = extractToolFramePlacements(lines, idToComponent, frame.idToView);
				placements = extracted.placements;
				return extracted.lines;
			};
			tuiRenderDescriptor = defineRenderOverride(this, wrappedTuiRender);
		}
		let succeeded = false;
		const previousFrame = getActiveIoViewFrame();
		setActiveIoViewFrame(frame);
		try {
			const result = Reflect.apply(original, this, args);
			succeeded = true;
			// Test harnesses may paint via doRender without tui.render; recover markers there.
			const previousLines = tuiPreviousLines(this);
			if (!sawTuiRender && previousLines) {
				const extracted = extractToolFramePlacements(previousLines, idToComponent, frame.idToView);
				this.previousLines = extracted.lines;
				placements = extracted.placements;
			}
			if (toolMouseInteractionActive()) toolMouseRawWrite?.(TOOL_MOUSE_MOTION_ENABLE);
			return result;
		} finally {
			setActiveIoViewFrame(previousFrame);
			if (originalTuiRender) restoreRenderOverride(this, tuiRenderDescriptor);
			for (const { target, descriptor } of restores.reverse()) {
				restoreRenderOverride(target, descriptor);
			}
			if (succeeded) {
				latestInteractionFrame = buildInteractionFrame(this, renderedTools, placements);
			}
		}
	};
	try {
		tui.doRender = wrapper;
	} catch {
		toolMouseRawWrite = null;
		return;
	}
	toolMouseRenderPatchTui = tui;
	toolMouseRenderPatchOriginal = original;
	toolMouseRenderPatchWrapper = wrapper;
	toolMouseRenderPatchState = patchState;
	if (toolMouseInteractionActive()) toolMouseRawWrite?.(TOOL_MOUSE_MOTION_ENABLE);
}

function handleToolMouseInput(data: string): { consume: true } | undefined {
	if (!getToolMouseTui()) return undefined;
	// Lazy-Proxy fullscreen: mouse is consumed by handleViewportInput wrapper (before official chain),
	// so handle keyboard only here (mouse events were already consumed in official listener and don't reach here).
	// Jump-to-bottom keys belong to Pi viewport (tui.altScreen.bottom, yielding when overlay is focused); don't duplicate here.
	if (fullscreenLazyTui(getToolMouseTui())) {
		scheduleScrollButtonSync(getToolMouseTui(), data);
		return undefined;
	}
	updateScrollButtonFromInput(getToolMouseTui(), data);
	// Off mode restores native input: wheel keeps scrolling through Pi's normal
	// dispatcher, while hover/click affordances are entirely inactive.
	if (!toolMouseInteractionActive()) return undefined;
	const packets = parseSgrMousePackets(data);
	if (!packets) {
		scheduleScrollButtonSync(getToolMouseTui(), data);
		return undefined;
	}
	// While text preview is active, clicks go to preview's handleInput (esc/copy/scrollbar)
	// rather than being swallowed by leftover tool regions; resumes once preview closes.
	if (hasActiveTextPreview()) return undefined;

	let consumed = false;
	for (const packet of packets) {
		updateToolSummaryHover(getToolMouseTui(), packet);
		if (isSgrLeftRelease(packet)) {
			resolveCollapsePress(getToolMouseTui(), packet);
			continue;
		}
		if (!isSgrLeftPress(packet)) {
			// Dragging with button held or wheel scrolling: position changed, no longer a click.
			if (!isSgrIdleMotion(packet)) clearPendingCollapsePressOnMove(packet);
			continue;
		}
		if (toggleToolAtMouseClick(getToolMouseTui(), packet)) {
			consumed = true;
		}
	}

	// Let scrolling, motion, release, and clicks outside tool results reach the
	// normal TUI input chain (including other extensions such as pi-zentui).
	scheduleScrollButtonSync(getToolMouseTui(), data);
	return consumed ? { consume: true } : undefined;
}

export function teardownToolMouseInteraction(
	owner: object = toolMouseInstallationOwner ?? DEFAULT_TOOL_MOUSE_OWNER,
): void {
	const current = patchRegistry.get<object>(TOOL_MOUSE_OWNER_KEY);
	if (current && current !== owner) return;
	if (sessionRenderTimer) {
		clearTimeout(sessionRenderTimer);
		sessionRenderTimer = null;
	}
	toolMouseInputUnsubscribe?.();
	toolMouseInputUnsubscribe = null;
	lastFullscreenHoverCell = null;
	setHoveredToolCallId(null);
	setHoveredToolGroup(null);
	setHoveredThinking(null);
	setHoveredMessageDisplay(null);
	setHoveredToolIo(null, null);
	setHoveredCompactAssistant(null);
	releaseToolCardMouseGuard();
	clearPendingCollapsePress();
	suppressOfficialCardClickUntil = 0;
	try {
		if (isLazyProxyTui(getToolMouseTui())) releaseFullscreenToolMouseMotion(getToolMouseTui());
		else getToolMouseTui()?.terminal?.write?.(TOOL_MOUSE_DISABLE);
	} catch {
		// The terminal may already be closed during shutdown.
	}
	try {
		toolMouseUi?.setWidget?.(TOOL_MOUSE_WIDGET_KEY, undefined);
	} catch {
		// The UI context may already have been reset during /reload.
	}
	restoreToolMouseRenderPatch();
	restoreFullscreenViewportInput(getToolMouseTui());
	restoreOfficialScrollToEnd(getToolMouseTui());
	resetScrollButtonState();
	setToolMouseTui(null);
	toolMouseUi = null;
	patchRegistry.dispose(TOOL_MOUSE_OWNER_KEY, owner);
	if (toolMouseInstallationOwner === owner) toolMouseInstallationOwner = null;
}

/** Off-mode cleanup: clear hover and jump-to-bottom button state (shared entry for cross-module rebind). */
export function resetToolHoverState(): void {
	setHoveredToolCallId(null);
	setHoveredThinking(null);
	setHoveredMessageDisplay(null);
	setHoveredCompactAssistant(null);
	setScrollButtonVisible(false);
	setScrollButtonHovered(false);
	resetStickyPromptState();
	restoreNativeScrollIndicatorText();
	restoreOfficialScrollToEnd(getToolMouseTui());
	releaseFullscreenToolMouseMotion(getToolMouseTui());
}

/**
 * Since pi 0.87, tool card result areas include a MouseRegion where left-clicking anywhere calls setExpanded.
 * ccstyle multi-line collapsed cards (rich diff) only allow declared remainder rows to expand;
 * swallow clicks elsewhere so official doesn't treat diff body as an expand trigger.
 * Skipped on 0.84 and earlier which lack handleMouse.
 */
const TOOL_CARD_MOUSE_GUARD_KEY = Symbol.for("pi.ccstyle.tool-card-mouse-guard");

type ToolCardMouseGuard = {
	prototype: any;
	original: (event: any) => any;
	wrapper: (event: any) => any;
};

/** Official click on an expanded card: any inner tool row in a group collapses the entire group. */
function collapseExpandedCardFromOfficialClick(component: any): void {
	if (typeof component?.setExpanded !== "function") return;
	const group = component?.[TOOL_GROUPING_PARENT_KEY];
	collapseExpandedCard(getToolMouseTui(), group instanceof ToolGroupComponent ? group : component);
}

function installToolCardMouseGuard(): void {
	const prototype = (ToolExecutionComponent as any)?.prototype;
	if (typeof prototype?.handleMouse !== "function") return;
	const previous = (globalThis as any)[TOOL_CARD_MOUSE_GUARD_KEY] as ToolCardMouseGuard | undefined;
	if (previous && previous.prototype === prototype && prototype.handleMouse === previous.wrapper)
		return;
	// Fetch current value as downstream each time; another extension may have wrapped it.
	const original = prototype.handleMouse;
	const wrapper = function (this: any, event: any) {
		if (event?.type === "click" && event.button === "left") {
			// Extension just collapsed an outer card: this click belongs to the same single click; swallow so inner tool doesn't re-expand.
			if (suppressOfficialCardClickUntil && Date.now() <= suppressOfficialCardClickUntil) {
				suppressOfficialCardClickUntil = 0;
				if (this?.expanded) collapseExpandedCardFromOfficialClick(this);
				return { handled: true };
			}
			// Whole-card click on expanded card: override official toggle to collapse (inner group row collapses whole group).
			if (this?.expanded && typeof this.setExpanded === "function") {
				collapseExpandedCardFromOfficialClick(this);
				return { handled: true };
			}
		}
		if (blocksOfficialCardToggle(this, event)) return { handled: true };
		return original.call(this, event);
	};
	prototype.handleMouse = wrapper;
	(globalThis as any)[TOOL_CARD_MOUSE_GUARD_KEY] = { prototype, original, wrapper };
}

function releaseToolCardMouseGuard(): void {
	const guard = (globalThis as any)[TOOL_CARD_MOUSE_GUARD_KEY] as ToolCardMouseGuard | undefined;
	if (!guard) return;
	if (guard.prototype?.handleMouse === guard.wrapper) guard.prototype.handleMouse = guard.original;
	(globalThis as any)[TOOL_CARD_MOUSE_GUARD_KEY] = undefined;
}

export function installToolMouseInteraction(
	ctx: any,
	owner: object = DEFAULT_TOOL_MOUSE_OWNER,
): void {
	teardownToolMouseInteraction(toolMouseInstallationOwner ?? owner);
	if (ctx?.mode !== "tui" || !ctx?.hasUI) return;
	if (typeof ctx.ui?.onTerminalInput !== "function" || typeof ctx.ui?.setWidget !== "function")
		return;

	toolMouseInstallationOwner = owner;
	patchRegistry.install(TOOL_MOUSE_OWNER_KEY, owner);
	installToolCardMouseGuard();
	setHoveredToolCallId(null);
	toolMouseUi = ctx.ui;
	// 0.84+ tui is a lazy Proxy: regular keeps native scrollback; fullscreen hit-tests via
	// official LayoutFrame and extension enables all-motion reporting needed for hover.
	ctx.ui.setWidget(TOOL_MOUSE_WIDGET_KEY, (tui: any, theme: any) => {
		setToolMouseTui(tui);
		setToolTuiFullscreen(fullscreenLazyTui(tui));
		if (isLazyProxyTui(tui)) {
			patchFullscreenViewportInput(tui);
			ensureFullscreenToolMouseMotion(tui);
			syncOfficialScrollToEnd(tui);
			setScrollButtonWidget({
				render: (width: number) => {
					patchFullscreenViewportInput(tui);
					ensureFullscreenToolMouseMotion(tui);
					syncOfficialScrollToEnd(tui);
					return renderScrollButton(width, theme);
				},
				invalidate() {},
				dispose: restoreNativeScrollIndicatorText,
			});
			return getScrollButtonWidget();
		}
		// Wrap doRender to capture the live frame for tool click/hover mapping.
		patchToolMouseMotionAfterRender(tui);
		if (toolMouseInteractionActive()) tui?.terminal?.write?.(TOOL_MOUSE_MOTION_ENABLE);
		const widget = {
			render: (width: number) => renderScrollButton(width, theme),
			invalidate() {},
		};
		setScrollButtonWidget(widget);
		return widget;
	});
	toolMouseInputUnsubscribe = ctx.ui.onTerminalInput(handleToolMouseInput);
}

function refreshToolRendererComponents(tui: any): void {
	const tools: any[] = [];
	collectToolComponents(tui, tools);
	for (const tool of tools) tool.invalidate?.();
}

export function scheduleSessionRender(refresh?: () => void): void {
	const tui = getToolMouseTui();
	if (!tui || typeof tui.requestRender !== "function") return;
	if (sessionRenderTimer) clearTimeout(sessionRenderTimer);
	// Restored transcripts are populated at different points for startup, reload,
	// and session replacement. Repaint after session_start and the surrounding UI
	// rebuild finish so messages are not left hidden until the next terminal input.
	sessionRenderTimer = setTimeout(() => {
		sessionRenderTimer = null;
		if (getToolMouseTui() !== tui) return;
		patchToolMouseMotionAfterRender(tui);
		refreshToolRendererComponents(tui);
		refresh?.();
		tui.requestRender(true);
	}, 0);
}
