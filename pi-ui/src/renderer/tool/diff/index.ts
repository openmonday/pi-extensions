import { createWriteToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { DEFAULT_TOOL_DISPLAY_CONFIG } from "../../../config/config.ts";
import { patchRegistry, WRITE_OWNERSHIP_SLOT } from "../../../utils/patch-keys.ts";
import {
	type DisplayConfigInput,
	renderEditDiffResult,
	renderWriteDiffResult,
} from "./diff-renderer.ts";
import { executeWriteWithMetadata, WriteExecutionMetadataStore } from "./write-execution.ts";

function resultText(result: any): string {
	const blocks = Array.isArray(result?.content) ? result.content : [];
	return blocks
		.filter((block: any) => block?.type === "text" && typeof block.text === "string")
		.map((block: any) => block.text)
		.join("\n");
}

/** Persist expanded large-diff "render all" state on the tool call across component rebuilds. */
function diffRenderAllState(context: any): { renderAll: boolean; onShowAll: () => void } {
	const state = context?.state ?? {};
	const renderAll = state.ccstyleDiffRenderAll === true;
	return {
		renderAll,
		onShowAll: () => {
			if (!context) return;
			const next = context.state ?? {};
			next.ccstyleDiffRenderAll = true;
			context.state = next;
		},
	};
}

function unavailableComponent(reason: string, theme: any) {
	return {
		render(width: number): string[] {
			return [
				truncateToWidth(
					theme.fg("warning", `⎿ diff unavailable: ${reason}`),
					Math.max(0, width),
					"",
				),
			];
		},
		invalidate() {},
	};
}

export function renderRichToolResult(
	toolName: string,
	result: any,
	options: any,
	theme: any,
	context: any,
	writeMetadata: WriteExecutionMetadataStore,
	/** Plain snapshot or live getter — getter lets /ccstyle panel changes repaint existing diffs. */
	displayConfig: DisplayConfigInput = DEFAULT_TOOL_DISPLAY_CONFIG,
): any | undefined {
	if (options?.isPartial || options?.isError || context?.isError) return undefined;
	const expanded = options?.expanded === true || context?.expanded === true;
	const renderAllState = diffRenderAllState(context);
	const filePath = context?.args?.file_path ?? context?.args?.path;
	if (toolName === "edit") {
		return renderEditDiffResult(
			result?.details,
			{
				expanded,
				...renderAllState,
				filePath,
				isHovered: options?.isHovered,
				invalidate: () => context?.invalidate?.(),
			},
			displayConfig,
			theme,
			resultText(result),
		);
	}
	if (toolName !== "write") return undefined;
	// Yield: when another extension owns `write`, skip rich diff and fall back to a regular result line.
	if (!ownsWriteTool()) return undefined;

	const metadata = writeMetadata.get(context?.toolCallId);
	if (!metadata) {
		return unavailableComponent("execution metadata is unavailable", theme);
	}
	if (metadata.diffUnavailableReason) {
		return unavailableComponent(metadata.diffUnavailableReason, theme);
	}
	return renderWriteDiffResult(
		typeof context?.args?.content === "string" ? context.args.content : undefined,
		{
			expanded,
			...renderAllState,
			filePath,
			previousContent: metadata.previousContent,
			fileExistedBeforeWrite: metadata.fileExistedBeforeWrite,
			isHovered: options?.isHovered,
			invalidate: () => context?.invalidate?.(),
		},
		displayConfig,
		theme,
		resultText(result),
	);
}

/** Source of the extension currently owning `write`, used for conflict reporting. */
export type ExternalWriteOwner = { source: string; path: string };

type WriteOwnershipState = {
	/** Whether `write` is executed by this plugin; undefined until checked (treated as owned for backwards compatibility). */
	owned?: boolean;
};

function writeOwnership(): WriteOwnershipState {
	return patchRegistry.ensure<WriteOwnershipState>(WRITE_OWNERSHIP_SLOT, () => ({}));
}

/**
 * Whether `write` is executed by this plugin. Only a registered write override captures
 * execution metadata; otherwise rendering must yield to regular result lines so cards
 * don't degrade to "diff unavailable".
 */
export function ownsWriteTool(): boolean {
	return writeOwnership().owned !== false;
}

/** Other extension currently owning `write`, or undefined if builtin/unregistered. */
function findExternalWriteOwner(pi: ExtensionAPI): ExternalWriteOwner | undefined {
	try {
		const tools = pi.getAllTools() as any[];
		const write = tools?.find((tool: any) => tool?.name === "write") as any;
		const sourceInfo = write?.sourceInfo;
		const source = sourceInfo?.source;
		if (!write || typeof source !== "string" || source === "builtin") return undefined;
		return { source, path: typeof sourceInfo?.path === "string" ? sourceInfo.path : "" };
	} catch {
		// `getAllTools` is unavailable before extension runtime binding.
		return undefined;
	}
}

export function installWriteOverride(
	pi: ExtensionAPI,
	store = new WriteExecutionMetadataStore(),
	/** Invoked once if `write` is already owned by another extension so the caller can warn about the conflict. */
	onExternalOwner?: (owner: ExternalWriteOwner) => void,
): WriteExecutionMetadataStore {
	if (typeof (pi as any).registerTool !== "function") return store;
	const state = writeOwnership();
	const external = findExternalWriteOwner(pi);
	if (external) {
		// Yield both execution and diff to the external owner; render layer uses `owned=false` to render regular result lines.
		state.owned = false;
		onExternalOwner?.(external);
		return store;
	}
	state.owned = true;
	const nativeWrite = createWriteToolDefinition(process.cwd()) as any;
	pi.registerTool({
		...nativeWrite,
		async execute(
			toolCallId: string,
			params: { path: string; content: string },
			signal: AbortSignal | undefined,
			_onUpdate: unknown,
			ctx: { cwd: string },
		) {
			return executeWriteWithMetadata(store, toolCallId, params, signal, ctx.cwd);
		},
	});
	return store;
}

export {
	DEFAULT_TOOL_DISPLAY_CONFIG,
	type DiffIndicatorMode,
	type DiffViewMode,
	type ToolDisplayConfig,
} from "../../../config/config.ts";
export type { DisplayConfigInput } from "./diff-renderer.ts";
export {
	buildStreamingWritePreview,
	STREAMING_WRITE_PREVIEW_LINES,
	STREAMING_WRITE_PREVIEW_LINES_EXPANDED,
	type StreamingWritePreview,
} from "./diff-renderer.ts";
export { WriteExecutionMetadataStore } from "./write-execution.ts";
