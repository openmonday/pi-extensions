/**
 * Compact edit/write lines and rich diff rendering.
 *
 * Extracted from mode.ts: title line and collapsed/expanded states reuse
 * mode=on rich diff. Finished results are cached across frames; pending results
 * are not cached so the loader animation does not freeze.
 */
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { getToolDisplayConfig } from "../../config/config.ts";
import { pendingDotColor, toolLoadingIcon } from "../../utils/tool-loading-icon.ts";
import { formatElapsedShort } from "../../utils/tool-metrics.ts";
import { sanitizeToolResultText } from "../../utils/tool-result-sanitize.ts";
import { editWriteExpandedCard, themeOf } from "./card.ts";
import { isToolCallHovered } from "../mouse/hover.ts";
import { styleChangeCounts } from "../tool/ccstyle-tool.ts";
import { displayConfigCacheKey } from "../tool/diff/diff-component.ts";
import {
	countEditDiffStats,
	countWriteDiffStats,
	isRichDiffComponent,
} from "../tool/diff/diff-renderer.ts";
import {
	buildStreamingWritePreview,
	renderRichToolResult,
	STREAMING_WRITE_PREVIEW_LINES,
} from "../tool/diff/index.ts";
import type { WriteExecutionMetadataStore } from "../tool/diff/write-execution.ts";
import { formatDisplayPath, showMoreHintText } from "../tool/names.ts";
import { expandedBodyComponent, insetComponent } from "../tool/result.ts";
import { renderExpandedToolResult } from "../tool/tool-io.ts";
import { toolCardBgSlot } from "../tool/tool-state.ts";

function compactEditWriteLine(
	component: any,
	width: number,
	writeMetadata?: WriteExecutionMetadataStore,
	options: { hint?: boolean; flushLeft?: boolean; showStats?: boolean } = {},
): string[] {
	const theme = themeOf();
	const name = String(component.toolName ?? "tool");
	const args = component.args ?? {};
	const path =
		typeof args.path === "string" && args.path
			? args.path
			: typeof args.file_path === "string" && args.file_path
				? args.file_path
				: "";
	const isError = component.result?.isError === true;
	const isPending = !component.result || component.isPartial === true;
	const icon = isError ? "✗" : isPending ? toolLoadingIcon() : "✓";
	// Pulse while executing (accent<->dim, driven by shared/round tick); stay solid accent while queued.
	const isRunning = isPending && Boolean(component?.executionStarted);
	const iconColor = isError
		? "error"
		: isPending
			? isRunning
				? pendingDotColor()
				: "accent"
			: "success";
	let statsText = "";
	let statsStyled = "";
	// Show stats in one place only: omit from title when body already renders +A -D (showStats=false).
	if (!isError && !isPending && options.showStats !== false) {
		const writeMeta = name === "write" ? writeMetadata?.get(component.toolCallId) : undefined;
		const stats =
			name === "edit"
				? countEditDiffStats(component.result?.details)
				: name === "write"
					? countWriteDiffStats(
							typeof args.content === "string" ? args.content : undefined,
							writeMeta?.previousContent,
							writeMeta?.fileExistedBeforeWrite,
						)
					: undefined;
		if (stats) {
			const counts = styleChangeCounts(
				(color, text) => theme.fg(color, text),
				stats.added,
				stats.removed,
			);
			statsText = counts.text;
			statsStyled = counts.styled;
			const elapsed = formatElapsedShort(writeMeta?.elapsedMs ?? 0);
			if (elapsed) {
				statsText += ` ·${elapsed}`;
				statsStyled += theme.fg("dim", ` ·${elapsed}`);
			}
		}
	}
	// Expanded card Box(1,1) already adds padding; collapsed line adds its own 1-col leading space.
	const iconPart = `${options.flushLeft ? "" : " "}${theme.fg(iconColor, icon)} `;
	const namePart = theme.fg("toolTitle", name);
	const clickable = options.hint !== false && component.expanded !== true;
	const clickText = clickable ? showMoreHintText() : "";
	const hintText = clickable ? ` · ${clickText}` : "";
	const fixedWidth =
		visibleWidth(iconPart) +
		visibleWidth(namePart) +
		visibleWidth(statsText) +
		visibleWidth(hintText);
	const pathWidth = Math.max(0, width - fixedWidth - (path ? 1 : 0));
	const pathPart =
		pathWidth > 0 && path ? ` ${formatDisplayPath(path, component.cwd, pathWidth)}` : "";
	// Keep separator dot dim; hover highlights only clickable text, matching compact summary lines.
	const hintPart = clickable
		? `${theme.fg("dim", " · ")}${theme.fg(isToolCallHovered(component.toolCallId) ? "text" : "dim", clickText)}`
		: "";
	const line = `${iconPart}${namePart}${theme.fg("muted", pathPart)}${statsStyled}${hintPart}`;
	return ["", truncateToWidth(line, width, "")];
}

/** Signal that the body already includes +A -D: the diff component reports this based on its own collapsed lines/width. */
function richDiffBodyShowsStats(component: unknown): boolean {
	const probe = (component as { bodyShowsStats?: () => boolean } | undefined)?.bodyShowsStats;
	return typeof probe === "function" && probe.call(component) === true;
}

/** expanded is captured in the rich diff closure, so cache collapsed/expanded separately to avoid re-running parseDiff every frame. */
const compactRichDiffCache = new WeakMap<
	object,
	{ result: unknown; collapsed?: unknown; expanded?: unknown }
>();

type CompactEditPaintHit = {
	width: number;
	theme: unknown;
	/** Expanded card background slot also participates in cache hit checks. */
	bgSlot: string;
	diffConfigKey: string;
	expanded: boolean;
	result: unknown;
	isPartial: boolean;
	args: unknown;
	hover: boolean;
	ioHover: unknown;
	lines: string[];
};
const compactEditPaintCache = new WeakMap<object, CompactEditPaintHit>();

function compactEditIoHover(component: any): unknown {
	const view = component?.resultRendererComponent;
	return typeof view?.getHoveredSection === "function" ? view.getHoveredSection() : null;
}

/**
 * Compact edit/write: title line + the same rich diff as mode=on.
 * Both collapsed and expanded go through `renderRichToolResult` with a single set of limits.
 * Finished results reuse lines across frames; pending is uncached so loader animation stays live.
 */
export function compactEditWriteLines(
	component: any,
	width: number,
	writeMetadata?: WriteExecutionMetadataStore,
): string[] {
	const expanded = component.expanded === true;
	const isPartial = component.isPartial === true;
	const pending = !component.result || isPartial;
	const hover = isToolCallHovered(component.toolCallId);
	const ioHover = compactEditIoHover(component);
	const theme = themeOf();
	const diffConfigKey = displayConfigCacheKey(getToolDisplayConfig());
	if (!pending) {
		const hit = compactEditPaintCache.get(component);
		if (
			hit &&
			hit.width === width &&
			hit.theme === theme &&
			hit.bgSlot === toolCardBgSlot(component) &&
			hit.diffConfigKey === diffConfigKey &&
			hit.expanded === expanded &&
			hit.result === component.result &&
			hit.isPartial === isPartial &&
			hit.args === component.args &&
			hit.hover === hover &&
			hit.ioHover === ioHover
		) {
			return hit.lines;
		}
	}
	const lines = paintCompactEditWrite(component, width, writeMetadata);
	if (!pending) {
		compactEditPaintCache.set(component, {
			width,
			theme,
			bgSlot: toolCardBgSlot(component),
			diffConfigKey,
			expanded,
			result: component.result,
			isPartial,
			args: component.args,
			hover,
			ioHover: compactEditIoHover(component),
			lines,
		});
	}
	return lines;
}

function paintCompactEditWrite(
	component: any,
	width: number,
	writeMetadata?: WriteExecutionMetadataStore,
): string[] {
	const theme = themeOf();
	const result = component.result;
	const expanded = component.expanded === true;
	const isError = result?.isError === true;
	const isPending = !result || component.isPartial === true;
	let candidate: unknown;
	if (!isPending && writeMetadata) {
		let entry = compactRichDiffCache.get(component);
		if (!entry || entry.result !== result) {
			entry = { result };
			compactRichDiffCache.set(component, entry);
		}
		const slot = expanded ? "expanded" : "collapsed";
		candidate = entry[slot];
		if (!isRichDiffComponent(candidate)) {
			candidate = renderRichToolResult(
				String(component.toolName ?? ""),
				result,
				{
					expanded,
					isPartial: component.isPartial === true,
					isError,
					isHovered: () => isToolCallHovered(component.toolCallId),
				},
				theme,
				component,
				writeMetadata,
				getToolDisplayConfig,
			);
			if (isRichDiffComponent(candidate)) entry[slot] = candidate;
		}
	}
	const hasRich = isRichDiffComponent(candidate);
	if (hasRich) {
		component.resultRendererComponent = candidate;
	}

	// Show stats in one place only: omit from title when body already has +A -D (diff header or 0-line summary).
	const showStats = !(hasRich && richDiffBodyShowsStats(candidate));
	const title = compactEditWriteLine(component, width, writeMetadata, {
		hint: !hasRich,
		showStats,
	});
	if (!hasRich && !expanded) {
		// Pending write streaming header: matches `on` mode (`⎿ Writing N lines…` + neutral gutter rows).
		if (
			isPending &&
			String(component.toolName ?? "") === "write" &&
			typeof component.args?.content === "string"
		) {
			const preview = buildStreamingWritePreview(
				component.args.content,
				width,
				theme,
				"",
				"   ⎿",
				STREAMING_WRITE_PREVIEW_LINES,
			);
			if (preview) return [...title, preview.head, ...preview.rows.map((row) => ` ${row}`)];
		}
		return title;
	}

	let detail: any;
	if (hasRich) {
		detail = expanded ? expandedBodyComponent(candidate) : insetComponent(candidate as any);
	} else {
		const outputText = sanitizeToolResultText(
			Array.isArray(result?.content)
				? result.content
						.filter((item: any) => item?.type === "text")
						.map((item: any) => String(item.text ?? ""))
						.join("\n")
				: "",
		);
		const state = component.state ?? {};
		component.state = state;
		detail = renderExpandedToolResult(
			outputText,
			theme,
			isError,
			state.ccstyleIoView,
			component.args,
			component,
			true, // Outer Box(1,1) already pads
		);
		component.resultRendererComponent = detail;
	}

	if (!expanded) {
		return [...title, ...detail.render(width)];
	}

	const box = editWriteExpandedCard(theme, component);
	box.addChild({
		render(innerWidth: number): string[] {
			return compactEditWriteLine(component, innerWidth, writeMetadata, {
				hint: false,
				flushLeft: true,
				showStats,
			}).slice(1);
		},
		invalidate() {},
	});
	box.addChild(detail);
	// Match native ToolExecutionComponent: Spacer(1) + Box, otherwise missing 1 line of spacing after the previous tool.
	return ["", ...box.render(width)];
}
