import type { Message, Tool, ToolCall, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import type { ToolInfo } from "@earendil-works/pi-coding-agent";

const PENDING_TOOL_RESULT_TEXT = "[Tool execution is still in progress in the main session.]";

/**
 * Build the exact tool declarations currently active in the parent session so
 * the request prefix matches the main session's KV cache.
 */
export function buildBtwTools(activeToolNames: readonly string[], allTools: readonly ToolInfo[]): Tool[] {
	const byName = new Map(allTools.map((tool) => [tool.name, tool]));
	const tools: Tool[] = [];
	for (const name of activeToolNames) {
		const info = byName.get(name);
		if (!info) continue;
		tools.push({
			name: info.name,
			description: info.description,
			parameters: info.parameters,
		});
	}
	return tools;
}

/**
 * If the main session is mid-turn with an assistant message containing tool
 * calls that do not yet have tool results, append placeholder toolResult
 * messages so the provider accepts the trailing user message without altering
 * any earlier messages in the cached prefix.
 */
export function closePendingToolCalls(messages: readonly Message[], now = Date.now()): Message[] {
	const result = [...messages];
	if (result.length === 0) return result;

	// Scan trailing toolResult messages to find which toolCallIds are already answered.
	const answeredIds = new Set<string>();
	let idx = result.length - 1;
	while (idx >= 0 && result[idx]!.role === "toolResult") {
		answeredIds.add((result[idx] as ToolResultMessage).toolCallId);
		idx--;
	}

	const lastNonToolResult = idx >= 0 ? result[idx] : undefined;
	if (!lastNonToolResult || lastNonToolResult.role !== "assistant") {
		return result;
	}

	const pendingCalls = lastNonToolResult.content.filter(
		(block): block is ToolCall => block.type === "toolCall" && !answeredIds.has(block.id),
	);

	for (const call of pendingCalls) {
		result.push({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: PENDING_TOOL_RESULT_TEXT }],
			isError: false,
			timestamp: now,
		});
	}

	return result;
}

/**
 * Wrap the user's side question as a trailing user message. Keeping the
 * instruction here instead of mutating systemPrompt preserves the parent's
 * KV cache prefix verbatim.
 */
export function buildBtwUserMessage(question: string, now = Date.now()): UserMessage {
	const text = [
		"<btw_side_question>",
		"The user is asking a quick side question while the main session continues.",
		"Do NOT call any tools. Answer directly and concisely from the conversation context already above.",
		"If the context does not contain enough information, say so briefly instead of guessing.",
		"</btw_side_question>",
		"",
		question,
	].join("\n");

	return {
		role: "user",
		content: [{ type: "text", text }],
		timestamp: now,
	};
}
