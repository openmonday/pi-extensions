import type { ThemeBg } from "@earendil-works/pi-coding-agent";
import { TOOL_LOADING_INTERVAL_MS, toolLoadingIcon } from "../../utils/tool-loading-icon.ts";
import { getToolMouseTui } from "../mouse/scroll.ts";

const activeAnimationContexts = new Set<any>();
let sharedAnimationTimer: ReturnType<typeof setTimeout> | null = null;

function clearAnimation(context: any) {
	if (context?.state) context.state.ccstyleAnimationLight = false;
	if (!context?.state?.ccstyleAnimationScheduled) return;
	context.state.ccstyleAnimationScheduled = false;
	activeAnimationContexts.delete(context);
	if (activeAnimationContexts.size === 0 && sharedAnimationTimer) {
		clearTimeout(sharedAnimationTimer);
		sharedAnimationTimer = null;
	}
}

export function clearAllAnimations() {
	for (const ctx of activeAnimationContexts) {
		ctx.state.ccstyleAnimationScheduled = false;
		ctx.state.ccstyleAnimationLight = false;
	}
	activeAnimationContexts.clear();
	if (sharedAnimationTimer) {
		clearTimeout(sharedAnimationTimer);
		sharedAnimationTimer = null;
	}
}

export function scheduleAnimation(
	context: any,
	options: { light?: boolean; intervalMs?: number } = {},
) {
	if (context.state == null) context.state = {};
	const state = context.state;
	// light: caller refreshes the loading frame inside render(), so the timer only requests a redraw;
	// otherwise the timer calls context.invalidate() (used by compact summaries, etc. to rebuild).
	// Write on every call per options so a prior `light` does not suppress invalidate on a non-light call.
	state.ccstyleAnimationLight = Boolean(options.light);
	if (state.ccstyleAnimationScheduled) return;
	state.ccstyleAnimationScheduled = true;
	activeAnimationContexts.add(context);
	if (!sharedAnimationTimer) {
		sharedAnimationTimer = setTimeout(() => {
			sharedAnimationTimer = null;
			const contexts = Array.from(activeAnimationContexts);
			activeAnimationContexts.clear();
			const tui = getToolMouseTui();
			const canRequestRender = typeof tui?.requestRender === "function";
			let lightFrames = false;
			for (const ctx of contexts) {
				ctx.state.ccstyleAnimationScheduled = false;
				if (ctx.state.ccstyleAnimationLight && canRequestRender) lightFrames = true;
				else ctx.invalidate?.();
			}
			if (lightFrames) tui.requestRender();
		}, options.intervalMs ?? TOOL_LOADING_INTERVAL_MS);
	}
}

/**
 * Tool calls seen in the current turn's streaming assistant message. Pi waits
 * until the full assistant message finishes before dispatching execution, so
 * tool rows should already animate their spinner during that startup window.
 * Old rows rebuilt from session resume or history stay out of this set and remain static.
 */
const liveToolCalls = new Set<string>();

/** Record tool call IDs from the current streaming assistant message. */
export function noteStreamingToolCalls(message: any): void {
	const content = Array.isArray(message?.content) ? message.content : [];
	for (const block of content) {
		const id = block?.type === "toolCall" ? block.id : undefined;
		if (typeof id === "string" && id) liveToolCalls.add(id);
	}
}

/** Remove a tool call from the waiting window once settled. */
export function retireLiveToolCall(toolCallId: unknown): void {
	if (typeof toolCallId === "string") liveToolCalls.delete(toolCallId);
}

export function clearLiveToolCalls(): void {
	liveToolCalls.clear();
}

/** Whether a tool row is in the waiting window (streaming or awaiting dispatch). */
export function isLiveToolCall(toolCallId: unknown): boolean {
	return typeof toolCallId === "string" && liveToolCalls.has(toolCallId);
}

export function pendingIcon(_name: string): string {
	return toolLoadingIcon();
}

type ToolVisualState = "pending" | "success" | "error";

/** Expanded card background color slot: maps 1-to-1 with tool status without reading config. */
export const TOOL_CARD_BG_SLOT: Record<ToolVisualState, ThemeBg> = {
	pending: "toolPendingBg",
	success: "toolSuccessBg",
	error: "toolErrorBg",
};

/** Status of a single tool card: error if failed, pending if no result or partial, otherwise success. */
export function toolCardStatus(tool: any): ToolVisualState {
	if (tool?.result?.isError === true || tool?.isError === true) return "error";
	if (tool?.isPartial === true || (tool?.executionStarted && !tool?.result) || !tool?.result) {
		return "pending";
	}
	return "success";
}

/**
 * Aggregated status across multiple tools in one card:
 * error if any failed, pending if none failed and any is pending, otherwise success.
 */
export function aggregateToolCardStatus(tools: readonly any[]): ToolVisualState {
	let pending = false;
	for (const tool of tools) {
		const value = toolCardStatus(tool);
		if (value === "error") return "error";
		if (value === "pending") pending = true;
	}
	return pending ? "pending" : "success";
}

/**
 * Background color slot for a single tool card.
 * edit/write added-line backgrounds are blended from `toolSuccessBg`, so a
 * successful card cannot reuse that green or two layers would stack.
 * Successful edit/write cards use neutral `toolPendingBg`; error cards still use `toolErrorBg`.
 */
export function toolCardBgSlot(tool: any): ThemeBg {
	const status = toolCardStatus(tool);
	const name = String(tool?.toolName ?? "");
	if ((name === "edit" || name === "write") && status !== "error") {
		return TOOL_CARD_BG_SLOT.pending;
	}
	return TOOL_CARD_BG_SLOT[status];
}

export function aggregateToolCardBgSlot(tools: readonly any[]): string {
	return TOOL_CARD_BG_SLOT[aggregateToolCardStatus(tools)];
}

export function settledIcon(_name: string, state: ToolVisualState | undefined): string {
	if (state === "success") return "✓";
	if (state === "error") return "✗";
	// toolIcon(name) previously always returned "●", now inlined; `name` kept to preserve exported signature.
	return "●";
}

export function setToolVisualState(context: any, visualState: ToolVisualState) {
	if (context.state == null) context.state = {};
	const state = context.state;
	if (visualState !== "pending") clearAnimation(context);
	if (state.ccstyleToolVisualState === visualState) return;
	state.ccstyleToolVisualState = visualState;
	// Do not invalidate synchronously from renderResult. Pi is already rendering
	// this tool row; recursively scheduling another render here can retain both
	// the finalized result component and its previous secondary/partial component,
	// which displays the result summary twice. The current render pass also
	// refreshes renderCall, so the settled icon still updates immediately.
}

function getToolVisualState(context: any): ToolVisualState | undefined {
	return context?.state?.ccstyleToolVisualState as ToolVisualState | undefined;
}

export function resolveToolVisualState(context: any): ToolVisualState | undefined {
	const visualState = getToolVisualState(context);
	if (visualState || context?.isPartial !== false) return visualState;
	const settledState: ToolVisualState = context?.isError ? "error" : "success";
	setToolVisualState(context, settledState);
	return settledState;
}

export function toolIconColor(context: any): "dim" | "error" | "success" | "muted" {
	const visualState = getToolVisualState(context);
	if (context?.isError || visualState === "error") return "error";
	if (visualState === "success") return "success";
	if (context?.isPartial || context?.executionStarted || visualState === "pending") return "dim";
	return "muted";
}

export function isToolExpanded(options: any, context: any): boolean {
	const local = context?.state?.ccstyleToolExpanded;
	return typeof local === "boolean" ? local : Boolean(options?.expanded ?? context?.expanded);
}
