import { humanizeToolLabel } from "./names.ts";

/**
 * MCP tool detection and title resolution, shared by single cards (default-mode)
 * and group rows / group headers (grouping).
 *
 * - Detection: tool name has an `mcp` segment (`mcp` gateway, `mcpScript`,
 *   `mcp__<server>`), or the adapter-registered label starts with `MCP:`. In
 *   default/none/short prefix modes direct tools lack an `mcp` segment
 *   (`github_search_code`, `search_code`), so detection relies on the label.
 * - Title: concrete tools use the real tool name exposed by the adapter without
 *   reformatting; only `mcp` / `mcpScript` entrypoints lack a concrete tool name
 *   and are humanized like regular tools (MCP / MCP Script).
 * - Argument summaries share `toolCallSummary`'s field chain; the gateway also
 *   promotes `args.tool` after the title.
 */

/** Identification info for a single MCP tool call. */
export type McpToolCall = {
	toolName: string;
	/** Tool definition; needed for label-based detection in default/none/short prefix modes (may be absent on session replay). */
	definition?: any;
};

const GATEWAY_TOOL_NAME = "mcp";
const SCRIPT_TOOL_NAME = "mcpScript";

export function isMcpToolDefinition(definition: any, toolName: string): boolean {
	const label = typeof definition?.label === "string" ? definition.label.trim() : "";
	if (/^MCP(?::|$)/i.test(label)) return true;
	if (toolName === GATEWAY_TOOL_NAME || toolName === SCRIPT_TOOL_NAME) return true;
	return /^mcp[_:-]|[_:-]mcp[_:-]/i.test(toolName);
}

/** Title: returns the resolved title for MCP tools (humanized for entrypoints, real tool name otherwise), or undefined for non-MCP. */
export function mcpToolTitle(call: McpToolCall): string | undefined {
	const { toolName } = call;
	if (!isMcpToolDefinition(call.definition, toolName)) return undefined;
	if (toolName === GATEWAY_TOOL_NAME || toolName === SCRIPT_TOOL_NAME) {
		return humanizeToolLabel(toolName);
	}
	return toolName;
}
