/**
 * Single-point compatibility adapter for Pi's internal interfaces.
 *
 * As a presentation-layer extension, we cannot rely solely on public APIs:
 * tool card shells, grouping, and mouse hit-testing depend on prototype and
 * instance fields of `ToolExecutionComponent` / `Container` /
 * `AssistantMessageComponent`. These fields are not part of Pi's extension
 * contract and may change in patch releases.
 *
 * Conventions:
 * - Centralize all "does prototype member exist" checks here; when missing,
 *   record an issue and let callers degrade gracefully (typically skipping
 *   the patch and falling back to Pi's native rendering) rather than throwing.
 * - Issues are surfaced once after session_start via `drainCompatIssues()`.
 * - After a Pi upgrade, prefer fixing minor incompatibilities here rather than
 *   scattering workarounds across modules.
 */
import { AssistantMessageComponent, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Container, Markdown } from "@earendil-works/pi-tui";

export type CompatIssue = {
	/** Affected feature name, e.g. "tool-execution". */
	feature: string;
	/** Path of the missing member. */
	missing: string;
};

/**
 * Patch bet manifest: upstream implementation coordinates each patch relies on.
 *
 * Declared ahead of runtime probing — probing only detects that a method is
 * gone, while this manifest tells us which upstream file to diff when
 * upgrading pi to judge whether a patch chain might break without waiting for
 * user bug reports.
 *
 * Convention: every patch against a prototype or internal field must have an
 * entry here; unregistered patch points appear as uncovered in /ccstyle diag.
 */
export type PatchBet = {
	/** Patch identifier (aligned with PATCH_NAME_KEY / feature name). */
	feature: string;
	/** Upstream file relied upon (relative path in the pi-mono repo). */
	source: string;
	/** Upstream members or behaviors relied upon. */
	depends: string;
	/** Earliest pi-coding-agent version verified when introducing this patch. */
	since: string;
};

export const PATCH_BETS: readonly PatchBet[] = [
	{
		feature: "tool-execution",
		source: "packages/coding-agent/src/modes/interactive/components/tool-execution.ts",
		depends:
			"ToolExecutionComponent.prototype.render / updateDisplay / contentBox / children / expanded / toolCallId",
		since: "1.4.0",
	},
	{
		feature: "assistant-message",
		source: "packages/coding-agent/src/modes/interactive/components/assistant-message.ts",
		depends:
			"AssistantMessageComponent.prototype.updateContent / contentContainer / markdownSlots / lastMessage / outputPad / isStreaming",
		since: "1.4.0",
	},
	{
		feature: "markdown",
		source: "packages/tui/src/components/markdown.ts",
		depends: "Markdown.prototype.render / setText / invalidate / cachedTokens WeakRef",
		since: "1.5.0",
	},
	{
		feature: "container",
		source: "packages/tui/src/tui.ts",
		depends: "Container.prototype.addChild / removeChild / clear / children array",
		since: "1.4.0",
	},

	{
		feature: "tool-grouping",
		source:
			"packages/coding-agent/src/modes/interactive/components/tool-execution.ts + assistant-message.ts",
		depends: "Mount order of ToolExecutionComponent in contentContainer / toolCall.id field",
		since: "1.4.0",
	},
	{
		feature: "transcript-gutter",
		source: "packages/tui/src/tui.ts + chatContainer layout",
		depends: "Transcript container position in component tree and direct message children",
		since: "1.5.0",
	},
	{
		feature: "tool-mouse",
		source: "packages/tui/src/tui-alt-screen.ts + layout.ts",
		depends:
			"tui.currentLayout (LayoutFrame) identity invalidation / SGR mouse stream / componentAtLocalRow coordinates",
		since: "1.5.0",
	},
	{
		feature: "main-screen-do-render",
		source: "packages/tui/src/tui-main-screen.ts",
		depends:
			"TuiMainScreen.applyLineResets / previousLines / previousViewportTop",
		since: "1.5.0",
	},
	{
		feature: "editor-factory",
		source: "packages/coding-agent editor factory chain",
		depends: "setEditorComponent replacement semantics / editor.handleInput instance wrapping",
		since: "1.4.0",
	},
	{
		feature: "write-ownership",
		source: "packages/coding-agent tool registry",
		depends: "registerTool first-wins semantics / toolDefinition vs builtInToolDefinition fields",
		since: "1.4.0",
	},
];

/** Look up a patch bet by feature (shared by diag and upgrade checks). */
export function patchBetFor(feature: string): PatchBet | undefined {
	return PATCH_BETS.find((bet) => bet.feature === feature);
}

const issues: CompatIssue[] = [];
const seenIssues = new Set<string>();
/** Last drained issues so diagnostics can still inspect session drift after session_start clears issues. */
let lastIssues: CompatIssue[] = [];

export function reportCompatIssue(feature: string, missing: string): void {
	const key = `${feature}\0${missing}`;
	if (seenIssues.has(key)) return;
	seenIssues.add(key);
	issues.push({ feature, missing });
}

/** Drain and clear compatibility warnings accumulated in the current session. */
export function drainCompatIssues(): CompatIssue[] {
	const drained = [...issues];
	issues.length = 0;
	seenIssues.clear();
	lastIssues = drained;
	return drained;
}

/** Last drained compatibility warnings (for diagnostics, without clearing). */
export function getCompatIssueHistory(): readonly CompatIssue[] {
	return lastIssues;
}

/** For tests only: inspect currently accumulated warnings without clearing. */
export function peekCompatIssues(): readonly CompatIssue[] {
	return issues;
}

function prototypeWith(ctor: any, methods: readonly string[], feature: string): any | undefined {
	const prototype = ctor?.prototype;
	if (!prototype) {
		reportCompatIssue(feature, "prototype");
		return undefined;
	}
	for (const method of methods) {
		if (typeof prototype[method] !== "function") {
			reportCompatIssue(feature, `prototype.${method}`);
			return undefined;
		}
	}
	return prototype;
}

export function getToolExecutionPrototype(): any | undefined {
	return prototypeWith(ToolExecutionComponent, ["render", "updateDisplay"], "tool-execution");
}

/**
 * Single-method existence check for modules that patch only one method.
 * Returns the prototype, or records an issue and returns undefined so callers abort the patch.
 */
export function getMethodPrototype(ctor: any, method: string, feature: string): any | undefined {
	const prototype = ctor?.prototype;
	if (!prototype) {
		reportCompatIssue(feature, "prototype");
		return undefined;
	}
	if (typeof prototype[method] !== "function") {
		reportCompatIssue(feature, `prototype.${method}`);
		return undefined;
	}
	return prototype;
}

export function getAssistantMessagePrototype(): any | undefined {
	return prototypeWith(AssistantMessageComponent, ["updateContent"], "assistant-message");
}

export function getMarkdownPrototype(): any | undefined {
	return prototypeWith(Markdown, ["render"], "markdown");
}

export function getContainerPrototype(): any | undefined {
	return prototypeWith(Container, ["addChild", "removeChild", "clear"], "container");
}

/** Tool card shell container (`contentBox`) is an internal Pi field used by mouse hit-testing and background patches. */
export function toolContentBox(tool: any): any | undefined {
	return tool?.contentBox;
}

export function toolChildren(tool: any): any[] | undefined {
	return Array.isArray(tool?.children) ? tool.children : undefined;
}

/** Extension / built-in tool definition: used by `preservesOriginalRenderer` to yield to native rendering. */
export function toolDefinitions(tool: any): { extension: any; builtIn: any } {
	return {
		extension: tool?.toolDefinition,
		builtIn: tool?.builtInToolDefinition,
	};
}

/** Viewport top for main-screen differential rendering; defaults to 0 (whole-buffer coordinates) when missing. */
export function tuiViewportTop(tui: any): number {
	const value = Number(tui?.previousViewportTop);
	return Number.isFinite(value) ? value : 0;
}

/** Previous frame's rendered lines on the main screen; may be absent in test harnesses. */
export function tuiPreviousLines(tui: any): string[] | undefined {
	return Array.isArray(tui?.previousLines) ? (tui.previousLines as string[]) : undefined;
}

/** Terminal dimensions; falls back to 80x24 when unavailable. */
export function tuiTerminalSize(tui: any): { columns: number; rows: number } {
	const columns = Math.max(1, Number(tui?.terminal?.columns) || 80);
	const rows = Math.max(1, Number(tui?.terminal?.rows) || Number.POSITIVE_INFINITY);
	return { columns, rows };
}
