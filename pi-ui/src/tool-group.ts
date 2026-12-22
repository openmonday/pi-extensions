/**
 * Minimalist auto-grouping for consecutive tool calls (`Multiple Tools` tree).
 *
 * When two or more consecutive non-diff `ToolExecutionComponent`s land in the
 * transcript (even across empty assistant turns / spacers), they automatically
 * fold into one compact tree:
 *
 *    ● Multiple Tools: 3 done · 1.4s · Read×2, Bash×1 · click to expand
 *    ├ ✓ Read pi-ui/src/editor.ts · 120 lines
 *    ├ ✓ Read pi-ui/src/tools.ts · 85 lines
 *    └ ✓ Bash npm --prefix pi-ui test · 1.2s
 *
 * `edit`, `write`, and `apply_patch` stay standalone so their rich diff cards
 * remain immediately visible. Click a tool title to toggle only that tool.
 * The group header and `Ctrl+O` still toggle the whole group.
 */

import {
	AssistantMessageComponent,
	type Theme,
	type ThemeColor,
	ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	Spacer,
	type TuiMouseEvent,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";

type MouseDispatchResult = ReturnType<Container["handleMouse"]>;
import {
	ASK_USER_TOOL_NAMES,
	CODEMODE_TOOL_NAME,
	SHELL_TOOL_NAMES,
	SUBAGENT_TOOL_NAMES,
	type ToolStatus,
	failureSummaryText,
	formatToolDuration,
	humanizeToolLabel,
	oneLine,
	outputLineCount,
	renderToolTitle,
	resultStatus,
	textFromResult,
	toolCallSummary,
} from "./tool-format.ts";

const PATCH_KEY = Symbol.for("pi-ui:tool-grouping-patch");
const ANCHOR_PATCH_KEY = Symbol.for("pi-ui:tool-expand-anchor-patch");
const PARENT_KEY = Symbol("pi-ui:tool-group-parent");

type ScrollViewLike = {
	scrollTop: number;
	isFollowingEnd: boolean;
	scrollTo: (scrollTop: number, options?: { disableFollow?: boolean }) => void;
};

/**
 * Lock the primary ScrollView at its current scrollTop right before expanding a tool,
 * so the clicked tool title stays anchored under the cursor while content opens downward.
 * Collapsing back restores end-following automatically once scrollTop reaches maxScrollTop.
 */
export function anchorScrollBeforeExpand(ui: unknown): void {
	const getPrimary = (ui as { getPrimaryScrollView?: () => ScrollViewLike } | undefined)?.getPrimaryScrollView;
	if (typeof getPrimary !== "function") return;
	const sv = getPrimary.call(ui);
	if (sv?.isFollowingEnd) {
		sv.scrollTo(sv.scrollTop, { disableFollow: true });
	}
}

const NON_GROUPABLE = new Set(["edit", "write", "apply_patch"]);
const RESULT_COUNT_TOOLS = new Set(["read", "grep", "find", "ls"]);
const SPINNER_INTERVAL_MS = 80;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const ANSI_STRIP_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const LEADING_ICON_RE =
	/^((?:\x1b\[[0-?]*[ -/]*[@-~])*)\s*(?:\x1b\[[0-?]*[ -/]*[@-~])*[✓✗○●⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏](?:\x1b\[[0-?]*[ -/]*[@-~])*\s+/;

type ToolLike = Component & {
	toolName?: string;
	args?: unknown;
	cwd?: string;
	isPartial?: boolean;
	executionStarted?: boolean;
	expanded?: boolean;
	setExpanded?: (expanded: boolean) => void;
	result?: {
		content?: unknown;
		details?: unknown;
		isError?: boolean;
		durationMs?: number;
	};
	ui?: { requestRender?: () => void };
	[PARENT_KEY]?: unknown;
};

type GroupingPatch = {
	active: boolean;
	enabled: () => boolean;
	theme?: Theme;
	groups: Set<ToolGroupComponent>;
	hover?: { tool: ToolLike; timer: ReturnType<typeof setTimeout> };
	animationTimer?: ReturnType<typeof setTimeout>;
	original: {
		addChild: (component: unknown) => void;
		removeChild: (component: unknown) => void;
		clear: () => void;
	};
	installed: {
		addChild: (component: unknown) => void;
		removeChild: (component: unknown) => void;
		clear: () => void;
	};
	dispose: () => void;
};

function viewportWidth(width: number): number {
	return Math.max(1, Math.min(width, Math.max(Math.floor(width * 0.88), width - 12)));
}

function spinnerGlyph(now = Date.now()): string {
	return SPINNER_FRAMES[Math.floor(now / SPINNER_INTERVAL_MS) % SPINNER_FRAMES.length]!;
}

function hasVisibleText(line: string): boolean {
	return line.replace(ANSI_STRIP_RE, "").trim().length > 0;
}

function toolNameOf(tool: ToolLike): string {
	return String(tool?.toolName ?? "tool");
}

function isGroupableTool(value: unknown): value is ToolLike {
	return (
		value instanceof ToolExecutionComponent &&
		!NON_GROUPABLE.has(toolNameOf(value as unknown as ToolLike).toLowerCase())
	);
}

function isIgnorableSibling(value: unknown): boolean {
	if (value instanceof Spacer) return true;
	if (!(value instanceof AssistantMessageComponent)) return false;
	const inner = (value as unknown as { contentContainer?: { children?: unknown[] } }).contentContainer?.children;
	return Array.isArray(inner) && inner.length === 0;
}

function previousSibling(children: unknown[], start: number): { child: unknown; index: number } | undefined {
	let skipped = 0;
	for (let index = start; index >= 0; index--) {
		const child = children[index];
		if (isIgnorableSibling(child) && skipped < 3) {
			skipped += 1;
			continue;
		}
		return { child, index };
	}
	return undefined;
}

function toolStatus(tool: ToolLike): ToolStatus {
	if (tool.isPartial !== false && !tool.result) return "pending";
	if (tool.isPartial === true) return "pending";
	return resultStatus(toolNameOf(tool), tool.result ?? {});
}

function statusIcon(status: ToolStatus, running: boolean, theme: Theme): string {
	if (status === "pending") return running ? theme.fg("accent", spinnerGlyph()) : theme.fg("dim", "●");
	if (status === "launched" || status === "active") return theme.fg("accent", "●");
	if (status === "halted") return theme.fg("dim", "○");
	if (status === "error") return theme.fg("error", "✗");
	return theme.fg("success", "✓");
}

function fallbackTheme(): Theme {
	const id = (_c: string, text: string) => text;
	return { fg: id, bg: id, bold: (t: string) => t } as unknown as Theme;
}

function collapsedTail(tool: ToolLike, status: ToolStatus, theme: Theme): { text: string; styled: string } | undefined {
	const lower = toolNameOf(tool).toLowerCase();
	const result = tool.result;
	const parts: string[] = [];
	let color: ThemeColor = "dim";

	if (status === "pending") {
		if (SHELL_TOOL_NAMES.has(lower) && result) {
			const lines = outputLineCount(textFromResult(result));
			if (lines > 0) parts.push(`${lines} ${lines === 1 ? "line" : "lines"}`);
		}
		if (SUBAGENT_TOOL_NAMES.has(lower)) {
			const details = result?.details as
				| { activity?: unknown; activityTarget?: unknown; toolUses?: unknown; durationMs?: unknown }
				| undefined;
			if (typeof details?.activity === "string" && details.activity.trim()) {
				const label = humanizeToolLabel(details.activity.trim());
				const target =
					typeof details.activityTarget === "string" && details.activityTarget.trim()
						? ` ${oneLine(details.activityTarget, 28)}`
						: "";
				parts.push(`${label}${target}…`);
			}
			if (typeof details?.toolUses === "number" && details.toolUses > 0) {
				parts.push(`${details.toolUses} tool use${details.toolUses === 1 ? "" : "s"}`);
			}
			if (typeof details?.durationMs === "number" && details.durationMs >= 1000) {
				parts.push(formatToolDuration(details.durationMs));
			}
		}
	} else if (status === "error" || status === "halted") {
		const details = SUBAGENT_TOOL_NAMES.has(lower) ? result?.details as { status?: unknown; error?: unknown } : undefined;
		const summary = details?.status === "stopped" ? "Stopped" : details?.error || failureSummaryText(textFromResult(result));
		parts.push(oneLine(summary, 44));
		color = status === "error" ? "error" : "dim";
	} else if (result) {
		if (RESULT_COUNT_TOOLS.has(lower)) {
			const text = textFromResult(result);
			const trimmed = text.trim();
			if (lower === "grep" && trimmed === "No matches found") parts.push("no matches");
			else if (lower === "find" && /^No files found/.test(trimmed)) parts.push("no files");
			else if (lower === "ls" && trimmed === "(empty directory)") parts.push("empty");
			else {
				const count = outputLineCount(text);
				if (count > 0) {
					const [sing, plur] =
						lower === "grep"
							? ["match", "matches"]
							: lower === "find"
								? ["file", "files"]
								: lower === "ls"
									? ["entry", "entries"]
									: ["line", "lines"];
					parts.push(`${count} ${count === 1 ? sing : plur}`);
				}
			}
		} else if (ASK_USER_TOOL_NAMES.has(lower)) {
			const details = result.details as { answers?: Array<{ answer?: unknown; selected?: unknown }>; questions?: Array<{ options?: Array<{ label?: unknown }> }> } | undefined;
			const first = details?.answers?.[0];
			if (first) {
				const opts = details?.questions?.[0]?.options ?? [];
				const ans = Array.isArray(first.selected)
					? first.selected
							.map((v) => (typeof v === "number" ? String(opts[v]?.label ?? "") : String(v ?? "")))
							.filter(Boolean)
							.join(", ")
					: String(first.answer ?? "").trim();
				if (ans) parts.push(`→ ${oneLine(ans, 36)}`);
			}
		} else if (lower === CODEMODE_TOOL_NAME) {
			const calls = Array.isArray((result.details as { calls?: unknown[] } | undefined)?.calls)
				? ((result.details as { calls: unknown[] }).calls.length)
				: 0;
			if (calls > 0) parts.push(`${calls} call${calls === 1 ? "" : "s"}`);
		} else if (SUBAGENT_TOOL_NAMES.has(lower)) {
			const d = result.details as
				| { toolUses?: unknown; agentId?: unknown; activity?: unknown; activityTarget?: unknown; backgroundReason?: unknown }
				| undefined;
			if (status === "launched") {
				const kind = d?.backgroundReason === "user_message" ? "moved to background" : "background";
				parts.push(d?.agentId ? `${kind} · ${d.agentId}` : kind);
			} else if (status === "active") {
				const active =
					typeof d?.activity === "string" && d.activity.trim()
						? `${humanizeToolLabel(d.activity.trim())}${
								typeof d.activityTarget === "string" && d.activityTarget.trim()
									? ` ${oneLine(d.activityTarget, 24)}`
									: ""
							}`
						: "";
				parts.push(active ? `Still running · ${active}` : "Still running");
			} else if (typeof d?.toolUses === "number" && d.toolUses > 0) {
				parts.push(`${d.toolUses} tool use${d.toolUses === 1 ? "" : "s"}`);
			}
		}

		const ms = result.durationMs;
		if (typeof ms === "number" && Number.isFinite(ms) && (SHELL_TOOL_NAMES.has(lower) ? ms >= 100 : ms >= 1000)) {
			parts.push(formatToolDuration(ms));
		}
	}

	if (parts.length === 0) return undefined;
	const text = ` · ${parts.join(" · ")}`;
	return { text, styled: theme.fg(color, text) };
}

function summarizeGroupCounts(
	counts: Record<ToolStatus, number>,
	theme: Theme,
): string {
	const entries: Array<[ToolStatus, string, ThemeColor]> = [
		["pending", "running", "dim"],
		["launched", "launched", "accent"],
		["active", "active", "accent"],
		["success", "done", "success"],
		["halted", "stopped", "dim"],
		["error", "failed", "error"],
	];
	return entries
		.filter(([key]) => counts[key] > 0)
		.map(([key, label, color]) => `${theme.fg(color, String(counts[key]))} ${label}`)
		.join(theme.fg("dim", " · "));
}

function summarizeToolLabels(tools: ToolLike[]): string {
	const counts = new Map<string, number>();
	for (const tool of tools) {
		const title = toolCallSummary(toolNameOf(tool), tool.args, tool.cwd).title;
		counts.set(title, (counts.get(title) ?? 0) + 1);
	}
	return [...counts]
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.map(([label, count]) => `${label}×${count}`)
		.join(", ");
}

function totalDurationText(tools: ToolLike[], pendingCount: number, theme: Theme): string {
	if (pendingCount > 0) return "";
	let total = 0;
	let known = 0;
	for (const tool of tools) {
		const ms = tool.result?.durationMs;
		if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) {
			total += ms;
			known += 1;
		}
	}
	if (known === 0 || total < 1000) return "";
	return theme.fg("dim", ` · ${formatToolDuration(total)}`);
}

function stripLeadingStatusIcon(line: string): string {
	return line.replace(LEADING_ICON_RE, "$1");
}

function expandedChildRows(tool: ToolLike, innerWidth: number, theme: Theme): string[] {
	const raw = tool.render(innerWidth);
	const lines = raw.filter(hasVisibleText);
	if (lines.length === 0) {
		const summary = toolCallSummary(toolNameOf(tool), tool.args, tool.cwd);
		return [renderToolTitle(summary, innerWidth, theme)];
	}
	lines[0] = stripLeadingStatusIcon(lines[0]!);
	return lines.map((line, index) => (index === 0 ? line : line.startsWith(" ") ? line.slice(1) : line));
}

function scheduleAnimation(patch: GroupingPatch): void {
	if (patch.animationTimer || !patch.active) return;
	patch.animationTimer = setTimeout(() => {
		patch.animationTimer = undefined;
		if (!patch.active) return;
		let ui: { requestRender?: () => void } | undefined;
		for (const group of patch.groups) {
			const running = (group.children as ToolLike[]).some((t) => toolStatus(t) === "pending" && t.executionStarted);
			if (!running) continue;
			group.invalidate();
			ui ??= (group.children as ToolLike[]).find((t) => typeof t.ui?.requestRender === "function")?.ui;
		}
		ui?.requestRender?.();
	}, SPINNER_INTERVAL_MS);
	(patch.animationTimer as unknown as { unref?: () => void }).unref?.();
}

// Pi dispatches moves only to the hit component, with no leave event. Like a
// transient scrollbar, expire the affordance without intercepting terminal input.
function showToolHint(patch: GroupingPatch, tool?: ToolLike): void {
	const previous = patch.hover;
	if (previous && previous.tool === tool) {
		previous.timer.refresh();
		return;
	}
	if (previous) {
		clearTimeout(previous.timer);
		patch.hover = undefined;
	}
	if (tool) {
		const timer = setTimeout(() => showToolHint(patch), 1000);
		timer.unref();
		patch.hover = { tool, timer };
	}
	if (patch.active) (tool ?? previous?.tool)?.ui?.requestRender?.();
}

/**
 * Minimalist grouped container for 2+ consecutive non-diff tools.
 * Implements `setExpanded` (for `Ctrl+O`) and `handleMouse` (for native Pi clicks).
 */
export class ToolGroupComponent extends Container {
	private readonly titleRows = new Map<number, ToolLike>();
	private readonly rowTools = new Map<number, ToolLike>();
	private readonly patch: GroupingPatch;

	constructor(patch: GroupingPatch) {
		super();
		this.patch = patch;
		patch.groups.add(this);
	}

	get expanded(): boolean {
		return this.children.length > 0 && (this.children as ToolLike[]).every((tool) => tool.expanded);
	}

	addTool(tool: ToolLike): void {
		if (this.children.length >= 2 && this.expanded) tool.setExpanded?.(true);
		this.children.push(tool);
		tool[PARENT_KEY] = this;
		this.invalidate();
	}

	removeTool(tool: ToolLike): void {
		if (this.patch.hover?.tool === tool) showToolHint(this.patch);
		const idx = this.children.indexOf(tool);
		if (idx >= 0) this.children.splice(idx, 1);
		if (tool[PARENT_KEY] === this) delete tool[PARENT_KEY];
		this.invalidate();
	}

	releaseTools(): ToolLike[] {
		if (this.patch.hover && this.children.includes(this.patch.hover.tool)) showToolHint(this.patch);
		const tools = [...(this.children as ToolLike[])];
		this.children.length = 0;
		this.patch.groups.delete(this);
		return tools;
	}

	setExpanded(expanded: boolean): void {
		for (const tool of this.children as ToolLike[]) {
			tool.setExpanded?.(expanded);
		}
		this.invalidate();
	}

	override handleMouse(event: TuiMouseEvent): MouseDispatchResult {
		if (event.type === "move" || event.type === "wheel" || event.type === "drag") {
			showToolHint(this.patch, event.type === "move" ? this.titleRows.get(event.y) : undefined);
			return undefined;
		}
		if (event.type !== "click" || event.button !== "left") return undefined;
		const ui = (this.children as ToolLike[]).find((t) => typeof t.ui?.requestRender === "function")?.ui;
		if (event.y === 1) {
			const nextExpanded = !this.expanded;
			if (nextExpanded) anchorScrollBeforeExpand(ui);
			this.setExpanded(nextExpanded);
		} else {
			const tool = this.titleRows.get(event.y) ?? this.rowTools.get(event.y);
			if (!tool || !this.children.includes(tool)) return undefined;
			const nextExpanded = !tool.expanded;
			if (nextExpanded) anchorScrollBeforeExpand(ui);
			tool.setExpanded?.(nextExpanded);
			this.invalidate();
		}
		ui?.requestRender?.();
		return {
			handled: true,
			render: true,
			target: {
				component: this,
				originX: (event.screenX ?? 0) - (event.x ?? 0),
				originY: (event.screenY ?? 0) - (event.y ?? 0),
				width: event.width ?? 0,
				height: event.height ?? 0,
			},
		};
	}

	override render(width: number): string[] {
		const theme = this.patch.theme ?? fallbackTheme();
		const tools = this.children as ToolLike[];
		const usable = viewportWidth(Math.max(1, width));

		const counts: Record<ToolStatus, number> = { pending: 0, launched: 0, active: 0, success: 0, halted: 0, error: 0 };
		const statuses = tools.map((tool) => {
			const st = toolStatus(tool);
			counts[st] += 1;
			return st;
		});

		if (tools.some((t, i) => statuses[i] === "pending" && t.executionStarted)) {
			scheduleAnimation(this.patch);
		}

		const titles = tools.map((t) => toolCallSummary(toolNameOf(t), t.args, t.cwd).title);
		const distinctTitles = new Set(titles);
		const groupLabel = distinctTitles.size === 1 ? titles[0]! : "Multiple Tools";
		const overallColor: ThemeColor =
			counts.error > 0
				? "error"
				: counts.pending > 0
					? "dim"
					: counts.launched > 0 || counts.active > 0
						? "accent"
						: counts.success > 0
							? "success"
							: "dim";

		const countText = summarizeGroupCounts(counts, theme);
		const duration = totalDurationText(tools, counts.pending, theme);
		const hint = theme.fg("dim", this.expanded ? " · click to collapse" : " · click to expand");
		const baseHead = ` ${theme.fg(overallColor, "●")} ${theme.bold(theme.fg("toolTitle", groupLabel))}: ${countText}`;
		const head =
			visibleWidth(baseHead) + visibleWidth(duration) + visibleWidth(hint) <= usable
				? `${baseHead}${duration}`
				: baseHead;

		const listBudget = usable - visibleWidth(head) - visibleWidth(hint) - 3;
		const listText =
			distinctTitles.size > 1 && listBudget >= 6
				? theme.fg("dim", ` · ${truncateToWidth(summarizeToolLabels(tools), listBudget, "…")}`)
				: "";

		const lines: string[] = ["", truncateToWidth(`${head}${listText}${hint}`, usable, "")];

		this.titleRows.clear();
		this.rowTools.clear();
		const innerWidth = Math.max(12, usable - 4);
		for (let i = 0; i < tools.length; i++) {
			const tool = tools[i]!;
			const st = statuses[i]!;
			const last = i === tools.length - 1;
			const branch = this.patch.hover?.tool === tool
				? theme.fg("accent", tool.expanded ? "▾" : "▸")
				: theme.fg("dim", last ? "└" : "├");
			const cont = last ? "   " : ` ${theme.fg("dim", "│")} `;
			const icon = statusIcon(st, Boolean(tool.executionStarted), theme);
			this.titleRows.set(lines.length, tool);
			this.rowTools.set(lines.length, tool);
			if (!tool.expanded) {
				const prefix = ` ${branch} ${icon} `;
				const room = Math.max(8, usable - visibleWidth(prefix));
				const summary = toolCallSummary(toolNameOf(tool), tool.args, tool.cwd);
				const tail = collapsedTail(tool, st, theme);
				const body = renderToolTitle(summary, room, theme, tail);
				lines.push(truncateToWidth(`${prefix}${body}`, usable, ""));
				continue;
			}
			const rows = expandedChildRows(tool, innerWidth, theme);
			for (let r = 0; r < rows.length; r++) {
				const lead = r === 0 ? ` ${branch} ${icon} ` : cont;
				this.rowTools.set(lines.length, tool);
				lines.push(truncateToWidth(`${lead}${rows[r]!}`, usable, ""));
			}
			if (!last) {
				this.rowTools.set(lines.length, tool);
				lines.push(` ${theme.fg("dim", "│")}`);
			}
		}
		return lines;
	}
}

function ungroupAll(patch: GroupingPatch): void {
	for (const group of [...patch.groups]) {
		const parent = (group as unknown as { [PARENT_KEY]?: Container })[PARENT_KEY];
		const children = parent?.children;
		if (!Array.isArray(children)) {
			patch.groups.delete(group);
			continue;
		}
		const idx = children.indexOf(group);
		if (idx < 0) {
			patch.groups.delete(group);
			continue;
		}
		const tools = group.releaseTools();
		for (const tool of tools) tool[PARENT_KEY] = parent;
		children.splice(idx, 1, ...tools);
	}
}

function normalizeGroup(group: ToolGroupComponent): void {
	if (group.children.length > 1) return;
	const parent = (group as unknown as { [PARENT_KEY]?: Container })[PARENT_KEY];
	const children = parent?.children;
	const idx = Array.isArray(children) ? children.indexOf(group) : -1;
	const tools = group.releaseTools();
	delete (group as unknown as { [PARENT_KEY]?: unknown })[PARENT_KEY];
	if (idx < 0 || !Array.isArray(children)) {
		for (const tool of tools) delete tool[PARENT_KEY];
		return;
	}
	for (const tool of tools) tool[PARENT_KEY] = parent;
	children.splice(idx, 1, ...tools);
}

function maybeGroup(patch: GroupingPatch, parent: Container, component: unknown): void {
	if (!patch.active || !patch.enabled() || parent instanceof ToolGroupComponent || !isGroupableTool(component)) {
		return;
	}
	const children = parent.children;
	if (!Array.isArray(children)) return;
	const index = children.indexOf(component);
	if (index < 0) return;

	const prior = previousSibling(children, index - 1);
	if (prior?.child instanceof ToolGroupComponent && (prior.child as unknown as { patch?: unknown }).patch === patch) {
		children.splice(index, 1);
		prior.child.addTool(component);
		return;
	}
	if (prior && isGroupableTool(prior.child)) {
		const group = new ToolGroupComponent(patch);
		group.addTool(prior.child);
		group.addTool(component);
		(group as unknown as { [PARENT_KEY]?: Container })[PARENT_KEY] = parent;
		children.splice(index, 1);
		children[prior.index] = group;
	}
}

export type ToolGroupingHooks = {
	setTheme(theme: Theme | undefined): void;
	shutdown(): void;
};

type AnchorPatch = {
	active: boolean;
	original: (event: TuiMouseEvent) => MouseDispatchResult;
	installed: (event: TuiMouseEvent) => MouseDispatchResult;
	dispose: () => void;
};

/**
 * Anchor the fullscreen ScrollView before a standalone ToolExecutionComponent expands on click,
 * so the clicked tool stays under the cursor while its output opens downward.
 * Hot-reload safe via a global symbol; call `shutdown()` on `session_shutdown`.
 */
export function installAnchoredToolExpand(): { shutdown(): void } {
	const g = globalThis as Record<symbol, unknown>;
	const previous = g[ANCHOR_PATCH_KEY] as AnchorPatch | undefined;
	previous?.dispose();

	const prototype = ToolExecutionComponent.prototype as unknown as {
		handleMouse?: (event: TuiMouseEvent) => MouseDispatchResult;
	};
	if (typeof prototype?.handleMouse !== "function") {
		return { shutdown() {} };
	}

	const original = prototype.handleMouse;
	const patch: AnchorPatch = {
		active: true,
		original,
		installed: original,
		dispose: () => {},
	};

	const installed = function (this: ToolLike, event: TuiMouseEvent): MouseDispatchResult {
		if (patch.active && event.type === "click" && event.button === "left" && !this.expanded && this.result) {
			anchorScrollBeforeExpand(this.ui);
		}
		return original.call(this, event);
	};

	patch.installed = installed;
	patch.dispose = () => {
		if (!patch.active) return;
		patch.active = false;
		if (prototype.handleMouse === installed) prototype.handleMouse = original;
		if (g[ANCHOR_PATCH_KEY] === patch) delete g[ANCHOR_PATCH_KEY];
	};

	prototype.handleMouse = installed;
	g[ANCHOR_PATCH_KEY] = patch;

	return {
		shutdown() {
			patch.dispose();
		},
	};
}

/**
 * Automatically aggregate consecutive non-diff tools into `ToolGroupComponent`.
 * Hot-reload safe via a global symbol; call `shutdown()` on `session_shutdown`.
 */
export function installToolGrouping(getEnabled: () => boolean): ToolGroupingHooks {
	const g = globalThis as Record<symbol, unknown>;
	const previous = g[PATCH_KEY] as GroupingPatch | undefined;
	previous?.dispose();

	const prototype = Container.prototype as unknown as {
		addChild: (component: unknown) => void;
		removeChild: (component: unknown) => void;
		clear: () => void;
	};
	if (typeof prototype?.addChild !== "function") {
		return { setTheme() {}, shutdown() {} };
	}

	const original = {
		addChild: prototype.addChild,
		removeChild: prototype.removeChild,
		clear: prototype.clear,
	};

	const patch: GroupingPatch = {
		active: true,
		enabled: getEnabled,
		groups: new Set(),
		original,
		installed: undefined as unknown as GroupingPatch["installed"],
		dispose: () => {},
	};

	patch.installed = {
		addChild(this: Container, component: unknown) {
			const res = original.addChild.call(this, component);
			maybeGroup(patch, this, component);
			return res;
		},
		removeChild(this: Container, component: unknown) {
			const parentGroup = (component as ToolLike | undefined)?.[PARENT_KEY];
			if (parentGroup instanceof ToolGroupComponent && (parentGroup as unknown as { [PARENT_KEY]?: unknown })[PARENT_KEY] === this) {
				parentGroup.removeTool(component as ToolLike);
				normalizeGroup(parentGroup);
				return;
			}
			const res = original.removeChild.call(this, component);
			if ((component as ToolLike | undefined)?.[PARENT_KEY] === this) {
				delete (component as ToolLike)[PARENT_KEY];
			}
			if (this instanceof ToolGroupComponent) normalizeGroup(this);
			if (component instanceof ToolGroupComponent) {
				for (const tool of component.releaseTools()) delete tool[PARENT_KEY];
			}
			return res;
		},
		clear(this: Container) {
			for (const child of [...(this.children ?? [])]) {
				if (child instanceof ToolGroupComponent) {
					for (const tool of child.releaseTools()) delete tool[PARENT_KEY];
				}
				const tagged = child as unknown as ToolLike | undefined;
				if (tagged?.[PARENT_KEY] === this) {
					delete tagged[PARENT_KEY];
				}
			}
			if (this instanceof ToolGroupComponent) patch.groups.delete(this);
			return original.clear.call(this);
		},
	};

	patch.dispose = () => {
		if (!patch.active) return;
		patch.active = false;
		showToolHint(patch);
		if (patch.animationTimer) {
			clearTimeout(patch.animationTimer);
			patch.animationTimer = undefined;
		}
		ungroupAll(patch);
		if (prototype.addChild === patch.installed.addChild) prototype.addChild = original.addChild;
		if (prototype.removeChild === patch.installed.removeChild) prototype.removeChild = original.removeChild;
		if (prototype.clear === patch.installed.clear) prototype.clear = original.clear;
		if (g[PATCH_KEY] === patch) delete g[PATCH_KEY];
	};

	prototype.addChild = patch.installed.addChild;
	prototype.removeChild = patch.installed.removeChild;
	prototype.clear = patch.installed.clear;
	g[PATCH_KEY] = patch;

	return {
		setTheme(theme) {
			patch.theme = theme;
		},
		shutdown() {
			patch.dispose();
		},
	};
}
