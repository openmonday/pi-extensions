import { visibleWidth } from "@earendil-works/pi-tui";
import { ThinkingPreviewBlock } from "../../feature/thinking/compact.ts";
import { isCompactAssistantComponent } from "../compact/mode.ts";
import { ToolGroupComponent } from "../tool/grouping.ts";
import { isMessageDisplayComponent } from "../tool/message-display.ts";
import { isSubagentNotificationView } from "../tool/subagent-notification.ts";
import { transcriptMappingWidth } from "../transcript/gutter.ts";
import { isToolExecutionComponent, stripTerminalSequencesPreservingLayout } from "./packets.ts";
import { getScrollButtonWidget } from "./scroll.ts";

export type ComponentRowHit = {
	component: any;
	row: number;
	/** Owning expanded group when an inner tool row is hit; regular card clicks still collapse the whole group. */
	group?: ToolGroupComponent;
	/** Outer panel when hitting inside a compact expanded panel; non-hint clicks collapse it. */
	owner?: any;
};

/**
 * Message-style cards: skill/compaction/branch-summary components plus standalone subagent notification rows.
 * Share the same click, hover, and single-expand rules.
 */
export function isMessageCard(component: any): boolean {
	return isMessageDisplayComponent(component) || isSubagentNotificationView(component);
}

/** Left/right hitbox padding columns so trackpad clicks 1-2 cols off still hit. */
export const HINT_HITBOX_PAD_COLS = 2;

/** Hit column range (1-based, inclusive, padded) for inline [click to show more] / [↑ Collapse] hints. */
export function collapsedHintHitbox(
	line: string,
	padCols = 0,
): { startCol: number; endCol: number } | null {
	const plain = stripTerminalSequencesPreservingLayout(line);
	const match =
		/(\([^()\n]*(?: \/ click|, (?:[\w/+]+\s+)?to (?:expand|show more|render all))\)|click to (?:show more|render all)|to (?:show more|render all)|↑ Collapse|to collapse)(?=\)?\s*$)/.exec(
			plain,
		);
	if (!match?.[1]) return null;
	const pad = Math.max(0, padCols);
	const rawStart = visibleWidth(plain.slice(0, match.index)) + 1;
	return {
		startCol: Math.max(1, rawStart - pad),
		endCol: rawStart + visibleWidth(match[1]) - 1 + pad,
	};
}

/**
 * Visible column ranges (1-based, inclusive) of inline OSC8 hyperlink text.
 * Segments wrapped by `\x1b]8;;URI ST text \x1b]8;;ST`; returns [] when none.
 */
export function osc8LinkRanges(line: string): Array<{ startCol: number; endCol: number }> {
	const ranges: Array<{ startCol: number; endCol: number }> = [];
	// Open must carry a non-empty URI (`8;params;URI ST`); close is empty (`8;;ST`). Keep them distinct.
	const openRe = /\x1b\]8;[^\x07\x1b]*;[^\x07\x1b]+(?:\x07|\x1b\\)/g;
	const closeRe = /\x1b\]8;;(?:\x07|\x1b\\)/g;
	let open: RegExpExecArray | null = openRe.exec(line);
	while (open !== null) {
		const textStart = open.index + open[0].length;
		closeRe.lastIndex = textStart;
		const close = closeRe.exec(line);
		const textEnd = close ? close.index : line.length;
		const text = line.slice(textStart, textEnd);
		if (text) {
			const startCol =
				visibleWidth(stripTerminalSequencesPreservingLayout(line.slice(0, textStart))) + 1;
			ranges.push({
				startCol,
				endCol: startCol + visibleWidth(stripTerminalSequencesPreservingLayout(text)) - 1,
			});
		}
		if (!close) break;
		openRe.lastIndex = close.index + close[0].length;
		open = openRe.exec(line);
	}
	return ranges;
}

/** Whether a visible column lies inside any OSC8 link segment (link clicks pass through to official handler). */
export function isOsc8LinkColumn(line: string, col: number): boolean {
	return osc8LinkRanges(line).some((range) => col >= range.startCol && col <= range.endCol);
}

/** Point query on the layout tree: deepest leaf box containing (x, y) (screen row -> component local row). */
export function fullscreenLeafAt(
	layout: any,
	x: number,
	y: number,
): { box: any; localRow: number } | null {
	const root = layout?.root;
	if (!root) return null;
	let best: { box: any; localRow: number } | null = null;
	let bestDepth = -1;
	const visit = (box: any, depth: number) => {
		if (!box) return;
		const clip = box.clip;
		if (!clip || x < clip.x || x >= clip.x + clip.width || y < clip.y || y >= clip.y + clip.height)
			return;
		const isLeaf = !Array.isArray(box.children) || box.children.length === 0;
		if (
			isLeaf &&
			y >= box.rect.y &&
			y < box.rect.y + Math.max(1, box.rect.height) &&
			depth > bestDepth
		) {
			best = { box, localRow: Math.max(0, y - box.rect.y) };
			bestDepth = depth;
		}
		for (const child of box.children ?? []) visit(child, depth + 1);
	};
	visit(root, 0);
	return best;
}

/** Leaves lack a scrollView; content width is determined by the nearest scroll ancestor. */
export function fullscreenContentWidth(box: any, terminalWidth: number): number {
	for (let current = box; current; current = current.parent) {
		if (typeof current.scrollView?.getContentWidth === "function") {
			return Math.max(1, current.scrollView.getContentWidth(terminalWidth));
		}
	}
	return terminalWidth;
}

/** Whether the clicked column is the official scrollbar column (pass through for official dragging). */
export function isScrollbarColumnAt(layout: any, x: number): boolean {
	let hit = false;
	const visit = (box: any) => {
		if (hit || !box) return;
		if (box.scrollView?.isScrollbarVisible && x === box.rect.x + box.rect.width - 1) {
			hit = true;
			return;
		}
		for (const child of box.children ?? []) visit(child);
	};
	visit(layout?.root);
	return hit;
}

/** Compact expanded cards map thinking via childAtRow; others drill down by rendered line count. */
function nestedChildAtRow(node: any, localRow: number, width: number): any {
	if (typeof node?.childAtRow === "function") {
		return node.childAtRow(localRow, width);
	}
	if (!Array.isArray(node?.children)) return null;
	let offset = 0;
	for (const child of node.children) {
		let count = 0;
		try {
			const rendered = child.render?.(width);
			if (Array.isArray(rendered)) count = rendered.length;
		} catch {
			count = 0;
		}
		if (localRow < offset + count) {
			return nestedChildAtRow(child, localRow - offset, width);
		}
		offset += count;
	}
	return null;
}

/**
 * A layout leaf box's component is usually a container (documentContainer, dock container, etc.)
 * holding tool cards and widgets in its children. Walk children by local row to find the hit component.
 */
export function componentAtLocalRow(
	component: any,
	localRow: number,
	width: number,
): ComponentRowHit | null {
	// Transcript gutter container: map height at the same reduced width used for render to prevent y drift;
	// pass the shifted width into recursive drill-down (parent's measured child row count already reflects the wrapper).
	const mappedWidth = transcriptMappingWidth(component, width);
	if (component instanceof ToolGroupComponent) {
		// Expanded group: first two rows (blank + header) belong to the group; remaining rows map to inner tools.
		const child = component.childAtRow(localRow, mappedWidth);
		return child ? { ...child, group: component } : { component, row: localRow };
	}
	if (isToolExecutionComponent(component)) {
		return { component, row: localRow };
	}
	if (isCompactAssistantComponent(component)) {
		// Collapsed: whole-line summary. Expanded: hit inner thinking/tool/text first; remaining blanks belong to the outer card.
		if (component.expanded === true) {
			const inner = nestedChildAtRow(component, localRow, width);
			if (inner) {
				// Expanded thinking has its own toggle state: clicking it collapses only itself, not the whole panel.
				const ownExpandable = inner instanceof ThinkingPreviewBlock && inner.expanded === true;
				return ownExpandable
					? { component: inner, row: localRow }
					: { component: inner, row: localRow, owner: component };
			}
		}
		return { component, row: localRow };
	}
	if (component instanceof ThinkingPreviewBlock) {
		return { component, row: localRow };
	}
	if (isMessageCard(component)) {
		return { component, row: localRow };
	}
	if (component === getScrollButtonWidget()) {
		return { component, row: localRow };
	}
	if (!Array.isArray(component.children)) return null;
	let offset = 0;
	for (const child of component.children) {
		let lines: string[] = [];
		try {
			const rendered = child.render?.(mappedWidth);
			if (Array.isArray(rendered)) lines = rendered.map((line) => String(line));
		} catch {
			lines = [];
		}
		if (localRow < offset + lines.length) {
			return (
				componentAtLocalRow(child, localRow - offset, mappedWidth) ?? {
					component: child,
					row: localRow - offset,
				}
			);
		}
		offset += lines.length;
	}
	return null;
}

/** Fullscreen single-expand: treat a group as one unit without recursing into its inner tools. */
export function collectFullscreenToolCards(
	component: any,
	out: any[],
	seen = new Set<any>(),
): void {
	if (!component || typeof component !== "object" || seen.has(component)) return;
	seen.add(component);
	if (
		isToolExecutionComponent(component) ||
		component instanceof ToolGroupComponent ||
		isCompactAssistantComponent(component) ||
		component instanceof ThinkingPreviewBlock ||
		isMessageCard(component)
	) {
		out.push(component);
		return;
	}
	if (!Array.isArray(component.children)) return;
	for (const child of component.children) collectFullscreenToolCards(child, out, seen);
}
