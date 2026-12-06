import {
	CustomMessageComponent,
	ExtensionRunner,
	type MessageRenderer,
} from "@earendil-works/pi-coding-agent";
import {
	Box,
	type Component,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { config } from "../../config/config.ts";
import { walkComponentTree } from "../../utils/component-tree.ts";
import { formatTokenCountWithUnit } from "../../utils/format.ts";
import {
	PROTOTYPE_ORIGINAL_KEY,
	patchRegistry,
	SUBAGENT_NOTIFICATION_RENDERER_PATCH as RENDERER_PATCH_KEY,
} from "../../utils/patch-keys.ts";
import { sanitizeToolResultText } from "../../utils/tool-result-sanitize.ts";
import type { GroupDisplayItem } from "./grouping.ts";
import { showMoreHintText } from "./names.ts";
import { formatToolDuration, toolViewportWidth } from "./result.ts";
import { TOOL_CARD_BG_SLOT } from "./tool-state.ts";

/**
 * `subagent-notification` from pi-subagents: customize display only, leaving the message intact.
 * Sent whenever an agent stops (completed, steered at turn cap, stopped, aborted, or errored),
 * so the title does not say "Finished" unconditionally — the outcome is written on the row.
 * Standalone instances render as an expandable row; adjacent to tools they merge into the
 * tool group via the display adapter. A single notification can carry multiple agents (`others`),
 * one row per agent.
 */

export const SUBAGENT_NOTIFICATION_TYPE = "subagent-notification";
export const AGENT_TOOL_NAME = "Agent";
const FINISHED_LABEL = "Subagent Finished";

type Fg = (color: string, text: string) => string;

/** Completion record for one agent in a notification. Any payload field may be missing and is omitted if absent. */
type FinishedSubagent = {
	id: string;
	description: string;
	status: string;
	failed: boolean;
	stats: string[];
	/** Result preview stored by pi-subagents; may already be truncated. */
	resultPreview: string;
	error: string;
	/** Transcript path at save time; file may no longer exist. */
	outputFile: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
	return typeof value === "string" ? sanitizeToolResultText(value).trim() : "";
}

/**
 * pi-subagents writes 0 for unavailable stats too (`turnCount` is always `?? 0`,
 * incomplete `durationMs` and unpriced `totalCost` are 0). Since the payload cannot
 * distinguish "measured 0" from "unmeasured", treat 0 as missing.
 */
function measured(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function plural(count: number, unit: string): string {
	return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** Estimated cost: prefixed with `~`, up to 4 decimals below $1. */
function formatCost(cost: number): string {
	if (cost < 0.0001) return "<$0.0001";
	if (cost >= 1) return `~$${cost.toFixed(2)}`;
	const rounded = Number(cost.toFixed(4));
	const decimals = (String(rounded).split(".")[1] ?? "").length;
	return `~$${rounded.toFixed(Math.max(2, decimals))}`;
}

/**
 * Stat rules: treat 0 as missing (pi-subagents writes 0 for unmeasured fields).
 * Supports both field naming conventions: notification payload uses totalTokens/totalCost;
 * tool result details use tokens.
 */
export function measuredStats(details: Record<string, unknown>): string[] {
	const stats: string[] = [];
	const turns = measured(details.turnCount);
	if (turns) stats.push(plural(turns, "turn"));
	const toolUses = measured(details.toolUses);
	if (toolUses) stats.push(plural(toolUses, "tool use"));
	const tokens = measured(details.totalTokens) ?? measured(details.tokens);
	if (tokens) stats.push(formatTokenCountWithUnit(tokens));
	const cost = measured(details.totalCost);
	if (cost) stats.push(formatCost(cost));
	const duration = measured(details.durationMs);
	if (duration) stats.push(formatToolDuration(duration));
	return stats;
}

/** Status classification: `stopped` is user-initiated and not a failure; `error`/`aborted` are real failures. */
export function isFailedSubagentStatus(status: string): boolean {
	return status === "error" || status === "aborted";
}

/** Neutral icon for `stopped`; non-failed statuses other than `completed` use ✓. */
export function subagentStatusIcon(status: string, failed: boolean): string {
	if (failed) return "✗";
	if (status === "stopped") return "⚠";
	return "✓";
}

/** Display label for status in result/stat rows, consistent with `outcomeText`. */
export function agentStatusLabel(status: string): string {
	return status === "steered" ? "completed (steered)" : status;
}

function toFinishedSubagent(details: Record<string, unknown>): FinishedSubagent {
	const status = text(details.status);
	const error = text(details.error);
	return {
		id: text(details.id),
		description: text(details.description),
		status,
		// `stopped` is user-initiated (not a failure); only `error`/`aborted` use ✗.
		// Without `status`, infer from `error` text; when `status` is present, trust it.
		failed: status ? isFailedSubagentStatus(status) : Boolean(error),
		stats: measuredStats(details),
		resultPreview: text(details.resultPreview),
		error,
		outputFile: text(details.outputFile),
	};
}

/** All agents in the notification: primary + `others`. When details are missing, yields a single bare finished row. */
function finishedSubagents(details: unknown): FinishedSubagent[] {
	const first = isRecord(details) ? details : {};
	const others = Array.isArray(first.others) ? first.others.filter(isRecord) : [];
	return [first, ...others].map(toFinishedSubagent);
}

/** Notification messages are immutable: parse once per message object so grouping receives the same records per frame. */
const subagentsByMessage = new WeakMap<object, FinishedSubagent[]>();

function messageSubagents(message: any): FinishedSubagent[] {
	if (!message || typeof message !== "object") return finishedSubagents(undefined);
	let subagents = subagentsByMessage.get(message);
	if (!subagents) {
		subagents = finishedSubagents(message.details);
		subagentsByMessage.set(message, subagents);
	}
	return subagents;
}

/**
 * Outcome wording aligned with pi-subagents' own renderer. `steered` means the soft
 * turn limit was reached and it wrapped up on time (not `steer_subagent`) — completed,
 * though output may be partial.
 */
function outcomeText(status: string): string {
	return status === "steered" ? "completed (steered)" : status;
}

function subagentTitle(subagent: FinishedSubagent, fg: Fg): string {
	return subagent.id
		? `${fg("toolTitle", FINISHED_LABEL)} ${fg("muted", subagent.id)}`
		: fg("toolTitle", FINISHED_LABEL);
}

/**
 * Collapsed row body (excluding status icon): title + agent id + outcome + available stats.
 * Shared by standalone rows and group rows. Plain `completed` omits outcome (✓ already shows it);
 * also omitted when `status` is absent.
 */
function subagentSummary(subagent: FinishedSubagent, width: number, fg: Fg): string {
	const outcome =
		subagent.status && subagent.status !== "completed"
			? ` ${fg("dim", "·")} ${fg(subagent.failed ? "error" : "warning", outcomeText(subagent.status))}`
			: "";
	const stats = subagent.stats.map((stat) => ` ${fg("dim", "·")} ${fg("dim", stat)}`).join("");
	return truncateToWidth(`${subagentTitle(subagent, fg)}${outcome}${stats}`, width, "…");
}

const DETAIL_INDENT = "  ";
/** Left rail for section bodies; the final section uses DETAIL_INDENT (matching └ indent in expanded tool cards). */
const SECTION_RAIL = "│ ";

/** Bold in addition to color: expanded tool card section headings are accent + bold. */
type Styler = {
	fg: Fg;
	bold(text: string): string;
};

function stylerFor(theme: any): Styler {
	return {
		fg: themeFg(theme),
		bold: (text) => (typeof theme?.bold === "function" ? theme.bold(text) : text),
	};
}

/** A section body: preserves explicit newlines and wraps overlong lines; border is added by detailRows. */
function sectionBody(value: string, width: number, color: string, styler: Styler): string[] {
	return value
		.split("\n")
		.flatMap((line) => (line ? wrapTextWithAnsi(line, Math.max(1, width)) : [""]))
		.map((line) => (line ? styler.fg(color, line) : ""));
}

/** One section inside an expanded card: heading in accent bold, body carries its own color. */
type DetailSection = { heading: string; body: string[] };

/**
 * Sections in expanded details: description, status, result preview, error, transcript.
 * Sections missing from payload are omitted. Body width excludes border (`│ ` 2 cols deducted by caller).
 */
function subagentSections(
	subagent: FinishedSubagent,
	width: number,
	styler: Styler,
): DetailSection[] {
	const sections: DetailSection[] = [];
	// Render description as its own section rather than a subtitle row, which lacks borders and would break the `│` guide.
	if (subagent.description) {
		sections.push({
			heading: "Description",
			body: sectionBody(subagent.description, width, "text", styler),
		});
	}
	if (subagent.status) {
		const color = subagent.failed ? "error" : subagent.status === "stopped" ? "warning" : "muted";
		const body = sectionBody(outcomeText(subagent.status), width, color, styler);
		if (subagent.stats.length) {
			body.push(...sectionBody(subagent.stats.join(" · "), width, "dim", styler));
		}
		sections.push({ heading: "Status", body });
	}
	if (subagent.resultPreview) {
		sections.push({
			heading: "Saved result preview",
			body: sectionBody(subagent.resultPreview, width, "toolOutput", styler),
		});
	}
	if (subagent.error) {
		sections.push({ heading: "Error", body: sectionBody(subagent.error, width, "error", styler) });
	}
	if (subagent.outputFile) {
		sections.push({
			heading: "Transcript",
			body: sectionBody(subagent.outputFile, width, "dim", styler),
		});
	}
	return sections;
}

/**
 * Expanded details after the title row: uses the same border chrome as expanded tool cards —
 * `├`/`└` corners + accent bold headings, body after `│ `, final section using 2-space indent,
 * and a `│` spacer between sections. Displays saved content only (no tool calls or transcript reads).
 */
function subagentDetailRows(subagent: FinishedSubagent, width: number, styler: Styler): string[] {
	// `width` is total columns available for this row (including section border); body deducts 2 cols for `│ `.
	const room = Math.max(1, width - SECTION_RAIL.length);
	const rows: string[] = [];
	const sections = subagentSections(subagent, room, styler);
	sections.forEach((section, index) => {
		const last = index === sections.length - 1;
		if (index) rows.push(styler.fg("dim", "│"));
		const bodyPrefix = last ? DETAIL_INDENT : SECTION_RAIL;
		const heading = wrapTextWithAnsi(styler.fg("accent", styler.bold(section.heading)), room);
		heading.forEach((line, lineIndex) => {
			rows.push(`${styler.fg("dim", lineIndex ? bodyPrefix : `${last ? "└" : "├"} `)}${line}`);
		});
		for (const line of section.body) {
			rows.push(
				line ? `${styler.fg("dim", bodyPrefix)}${line}` : styler.fg("dim", last ? "" : "│"),
			);
		}
	});
	return rows;
}

/** Wrap each row to `width`, preserving blank lines. Box neither wraps nor truncates, and group panels only truncate, so pre-wrap here. */
function wrapRows(rows: string[], width: number): string[] {
	return rows.flatMap((row) => (row ? wrapTextWithAnsi(row, Math.max(1, width)) : [""]));
}

function statusIcon(subagent: FinishedSubagent, fg: Fg): string {
	const icon = subagentStatusIcon(subagent.status, subagent.failed);
	if (subagent.failed) return fg("error", icon);
	if (icon === "⚠") return fg("warning", icon);
	return fg("success", icon);
}

/**
 * Per-message expand/collapse state for the mouse layer: CustomMessageComponent invokes
 * the renderer on every rebuild (invalidate, theme switch), so state cannot live on the
 * view instance alone. Record the global base state (`options.expanded` via
 * CustomMessageComponent.setExpanded); invalidate local override whenever global state changes
 * so the latest user action wins.
 */
const localExpansion = new WeakMap<object, { base: boolean; expanded: boolean }>();

function resolveExpanded(message: object, base: boolean): boolean {
	const local = localExpansion.get(message);
	if (local?.base === base) return local.expanded;
	localExpansion.delete(message);
	return base;
}

class FinishedSubagentView implements Component {
	private readonly message: object;
	private readonly subagents: FinishedSubagent[];
	private readonly theme: any;
	private readonly fg: Fg;
	private readonly pad: number;
	private readonly base: boolean;
	private _expanded: boolean;
	/** Hovering the expand hint in fullscreen (set by mouse layer via setHintHovered) highlights the hint text. */
	private hintHovered = false;

	constructor(message: object, theme: any, pad: number, base: boolean) {
		this.message = message;
		this.subagents = messageSubagents(message);
		this.theme = theme;
		this.fg = (color, value) => theme.fg(color, value);
		this.pad = pad;
		this.base = base;
		this._expanded = resolveExpanded(message, base);
	}

	get expanded(): boolean {
		return this._expanded;
	}

	/** Mouse-layer click toggle (same path as message cards). */
	setExpanded(expanded: boolean): void {
		this._expanded = expanded;
		localExpansion.set(this.message, { base: this.base, expanded });
	}

	render(width: number): string[] {
		return this._expanded ? this.renderExpanded(width) : this.renderCollapsed(width);
	}

	private renderCollapsed(width: number): string[] {
		const fg = this.fg;
		const rowWidth = toolViewportWidth(width);
		const indent = " ".repeat(this.pad);
		const hint = ` ${fg("dim", "·")} ${fg(this.hintHovered ? "text" : "dim", showMoreHintText())}`;
		const last = this.subagents.length - 1;
		return this.subagents.map((subagent, index) => {
			const prefix = `${indent}${statusIcon(subagent, fg)} `;
			const tail = index === last ? hint : "";
			const room = Math.max(0, rowWidth - visibleWidth(prefix) - visibleWidth(tail));
			// When too narrow for the hint, truncate hint together with row (matching group cards); Ctrl+O still expands.
			return truncateToWidth(
				`${prefix}${subagentSummary(subagent, room, fg)}${tail}`,
				rowWidth,
				"",
			);
		});
	}

	/** Expanded card: uses the same background palette as expanded tool cards; error bg if any agent failed. */
	private renderExpanded(width: number): string[] {
		const fg = this.fg;
		const styler = stylerFor(this.theme);
		const failed = this.subagents.some((subagent) => subagent.failed);
		const slot = TOOL_CARD_BG_SLOT[failed ? "error" : "success"];
		const box = new Box(this.pad, 1, (line) => this.theme.bg(slot, line));
		const subagents = this.subagents;
		box.addChild({
			// Wrap title rows only; detail rows are pre-wrapped to inner width and must not re-wrap or `│` breaks onto the next line.
			render: (inner: number) => {
				const rows: string[] = [];
				subagents.forEach((subagent, index) => {
					if (index) rows.push("");
					rows.push(
						...wrapRows([`${statusIcon(subagent, fg)} ${subagentTitle(subagent, fg)}`], inner),
					);
					rows.push(...subagentDetailRows(subagent, inner - SECTION_RAIL.length, styler));
				});
				return rows;
			},
			invalidate() {},
		});
		return box.render(width);
	}

	setHintHovered(hovered: boolean): void {
		this.hintHovered = hovered;
	}

	invalidate(): void {}
}

/**
 * Standalone subagent notification row. The mouse layer treats it like a message card:
 * hint hover highlighting, click-hint to expand, and click-expanded-card to collapse
 * all use `expanded` / `setExpanded` / `setHintHovered`.
 */
export function isSubagentNotificationView(value: unknown): boolean {
	return value instanceof FinishedSubagentView;
}

/** Message renderer for `subagent-notification` when rendered standalone. */
export const renderSubagentNotification: MessageRenderer = (message, options, theme) =>
	new FinishedSubagentView(message, theme, Math.max(0, options.outputPad), options.expanded);

/** Mounted subagent notification in the transcript (Pi's CustomMessageComponent). */
export function isSubagentNotificationComponent(value: unknown): boolean {
	return (
		value instanceof CustomMessageComponent &&
		(value as any).message?.customType === SUBAGENT_NOTIFICATION_TYPE
	);
}

type RendererLookup = (this: unknown, customType: string) => MessageRenderer | undefined;

type RendererLookupPatch = {
	active: boolean;
	/** Render a notification per active mode; `upstream` is the original lookup result. */
	render(
		upstream: MessageRenderer | undefined,
		...args: Parameters<MessageRenderer>
	): Component | undefined;
	dispose(): void;
};

/**
 * CustomMessageComponent stores the lookup result and calls it on every rebuild:
 * checking `mode` at call time avoids binding to the patch instance that emitted it —
 * after `/reload` it delegates to the current patch (new module's config & renderer),
 * and once disposed it reverts to native.
 */
function modeAwareRenderer(upstream: MessageRenderer | undefined): MessageRenderer {
	const renderer: MessageRenderer = (message, options, theme) => {
		const patch = patchRegistry.get<RendererLookupPatch>(RENDERER_PATCH_KEY);
		return patch?.active
			? patch.render(upstream, message, options, theme)
			: upstream?.(message, options, theme);
	};
	(renderer as any)[RENDERER_PATCH_KEY] = true;
	return renderer;
}

/**
 * Pi only uses the first-loaded extension's registered renderer per customType
 * (`ExtensionRunner.getMessageRenderer`): registering loses to an earlier-loaded
 * `pi-subagents`, or shadows it if loaded earlier so `off` cannot restore native view.
 * Instead of registering, intercept lookup for `subagent-notification` with a
 * mode-aware dispatcher: on/compact renders our finished row, off delegates back to
 * the original lookup result (pi-subagents' renderer, or undefined for Pi's generic card).
 * Other customTypes pass through untouched. Returns dispose (safe across `/reload`).
 */
export function installSubagentNotificationRenderer(): () => void {
	patchRegistry.get<RendererLookupPatch>(RENDERER_PATCH_KEY)?.dispose();
	const prototype = ExtensionRunner.prototype as any;
	let original: RendererLookup = prototype.getMessageRenderer;
	// If upstream Pi renames or removes this method, return undefined so Pi falls back
	// to its generic custom card instead of crashing on `undefined.call`.
	if (typeof original !== "function") return () => {};
	// Unwrap any stale inactive patch at the outermost layer (lost ownership slot) without touching third-party wrappers.
	while ((original as any)[RENDERER_PATCH_KEY] && (original as any)[PROTOTYPE_ORIGINAL_KEY]) {
		original = (original as any)[PROTOTYPE_ORIGINAL_KEY];
		if (typeof original !== "function") return () => {};
	}
	const installed: RendererLookup = function (this: unknown, customType) {
		const upstream = original.call(this, customType);
		if (!patch.active || customType !== SUBAGENT_NOTIFICATION_TYPE) return upstream;
		// Already dispatched if an inner patch from this plugin is present.
		return (upstream as any)?.[RENDERER_PATCH_KEY] ? upstream : modeAwareRenderer(upstream);
	};
	(installed as any)[RENDERER_PATCH_KEY] = true;
	(installed as any)[PROTOTYPE_ORIGINAL_KEY] = original;
	const patch: RendererLookupPatch = {
		active: true,
		render: (upstream, message, options, theme) =>
			config.mode === "off"
				? upstream?.(message, options, theme)
				: renderSubagentNotification(message, options, theme),
		dispose() {
			if (!patch.active) return;
			patch.active = false;
			// Cannot unwrap if wrapped by another extension: keep as inactive pass-through without disturbing their wrapper.
			if (prototype.getMessageRenderer === installed) {
				prototype.getMessageRenderer = original;
			}
			patchRegistry.dispose(RENDERER_PATCH_KEY, patch);
		},
	};
	prototype.getMessageRenderer = installed;
	patchRegistry.install(RENDERER_PATCH_KEY, patch);
	return patch.dispose;
}

/**
 * Rebuild mounted notifications for the current mode (after `/ccstyle on|compact|off` or `session_start`).
 * `/reload` and `/resume` rebuild the transcript before emitting `session_start`, so those cards
 * still hold the pre-patch lookup result: swap in our mode-aware dispatcher while preserving
 * the original as upstream.
 */
export function refreshSubagentNotifications(root: unknown): void {
	const active = patchRegistry.get<RendererLookupPatch>(RENDERER_PATCH_KEY)?.active === true;
	walkComponentTree(root, (value) => {
		if (!isSubagentNotificationComponent(value)) return;
		if (active && !value.customRenderer?.[RENDERER_PATCH_KEY]) {
			value.customRenderer = modeAwareRenderer(value.customRenderer);
		}
		// CustomMessageComponent.invalidate triggers rebuild and re-invokes the renderer.
		value.invalidate?.();
		return false;
	});
}

function themeFg(theme: any): Fg {
	return (color, value) => theme?.fg?.(color, value) ?? value;
}

type ExpandedRowsCache = { width: number; theme: unknown; rows: string[] };

function subagentItem(subagent: FinishedSubagent): GroupDisplayItem {
	let cache: ExpandedRowsCache | undefined;
	return {
		name: SUBAGENT_NOTIFICATION_TYPE,
		label: FINISHED_LABEL,
		status: subagent.failed ? "error" : "success",
		summary: (width, theme) => subagentSummary(subagent, width, themeFg(theme)),
		expandedRows(width, theme) {
			if (cache?.width === width && cache.theme === theme) return cache.rows;
			const styler = stylerFor(theme);
			// First line follows `├ ✓ ` (4 cols); continuation prefix (`│ `) adds 2 cols via grouping, and details have 2 cols of border.
			// Grouping truncates without wrapping, so pre-wrap here. Trailing blank line separates details from the next item.
			const room = Math.max(1, width - 4);
			const rows = [
				...wrapRows([subagentTitle(subagent, styler.fg)], width - 4),
				...subagentDetailRows(subagent, room, styler),
				"",
			];
			cache = { width, theme, rows };
			return rows;
		},
		// `theme` is a stable proxy whose identity persists across theme switches: rely on group invalidate to drop stale colored rows.
		invalidate() {
			cache = undefined;
		},
	};
}

const itemsBySubagents = new WeakMap<FinishedSubagent[], GroupDisplayItem[]>();

/**
 * Display adapter: each agent counts as one item in the group (included in group header counts,
 * but not a tool execution so usage is not double-counted). Returns undefined for non-notifications.
 */
export function subagentNotificationItems(component: unknown): GroupDisplayItem[] | undefined {
	if (!isSubagentNotificationComponent(component)) return undefined;
	const subagents = messageSubagents((component as any).message);
	let items = itemsBySubagents.get(subagents);
	if (!items) {
		items = subagents.map(subagentItem);
		itemsBySubagents.set(subagents, items);
	}
	return items;
}
