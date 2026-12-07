import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import { buildBtwTools, buildBtwUserMessage, closePendingToolCalls } from "../src/context.ts";

function makeAssistantWithTools(toolCallIds: string[]): AssistantMessage {
	return {
		role: "assistant",
		content: toolCallIds.map((id) => ({
			type: "toolCall",
			id,
			name: "read",
			arguments: { path: "foo.ts" },
		})),
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 1000,
	};
}

test("buildBtwTools preserves active tool order and schemas", () => {
	const allTools = [
		{ name: "write", description: "write file", parameters: { type: "object" } },
		{ name: "read", description: "read file", parameters: { type: "object" } },
		{ name: "bash", description: "run shell", parameters: { type: "object" } },
	] as unknown as ToolInfo[];

	const tools = buildBtwTools(["read", "bash", "missing"], allTools);
	assert.deepEqual(
		tools.map((t) => t.name),
		["read", "bash"],
	);
});

test("closePendingToolCalls appends placeholder results only for unanswered calls", () => {
	const answeredResult: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "tc-1",
		toolName: "read",
		content: [{ type: "text", text: "file contents" }],
		isError: false,
		timestamp: 1001,
	};
	const messages: Message[] = [makeAssistantWithTools(["tc-1", "tc-2"]), answeredResult];

	const closed = closePendingToolCalls(messages, 2000);
	assert.equal(closed.length, 3);
	const added = closed[2] as ToolResultMessage;
	assert.equal(added.role, "toolResult");
	assert.equal(added.toolCallId, "tc-2");
	assert.equal(added.toolName, "read");
	assert.equal(added.timestamp, 2000);
});

test("closePendingToolCalls leaves completed conversations untouched", () => {
	const messages: Message[] = [
		{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
	];
	const closed = closePendingToolCalls(messages, 2000);
	assert.deepEqual(closed, messages);
});

test("buildBtwUserMessage embeds side-question instruction and user question", () => {
	const msg = buildBtwUserMessage("what port is used?", 3000);
	assert.equal(msg.role, "user");
	assert.equal(msg.timestamp, 3000);
	const text = (msg.content[0] as { type: "text"; text: string }).text;
	assert.match(text, /Do NOT call any tools/);
	assert.match(text, /what port is used\?/);
});
