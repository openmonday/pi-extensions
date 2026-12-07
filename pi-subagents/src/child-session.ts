/**
 * child-session.ts — build a child AgentSession for a subagent.
 */

import { join } from "node:path";
import type { AssistantMessage, Model, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "#src/model";

/** Tools a child must not get, so subagents cannot spawn subagents. */
export const SUBAGENT_TOOL_NAMES = ["subagent", "get_subagent_result", "steer_subagent"];
const SUBAGENT_TOOL_NAME_SET = new Set(SUBAGENT_TOOL_NAMES);

export const CHILD_PROMPT_NOTE =
  "You are a subagent working on a task delegated by a parent agent. Work autonomously; " +
  "you cannot ask the user questions. Finish with a concise final answer — it is returned to the parent verbatim.";

/**
 * Wrap the first prompt of a context-inheriting subagent with the subagent
 * instructions so the parent's systemPrompt stays byte-identical for KV cache reuse.
 */
export function formatInheritedPrompt(prompt: string): string {
  return `<subagent_instructions>\n${CHILD_PROMPT_NOTE}\n</subagent_instructions>\n\n${prompt}`;
}

/**
 * Runtime guard for forked subagents:
 * 1. Keeps the parent's systemPrompt byte-identical (bypassing duplicate project_context/cwd wrapping).
 * 2. Keeps the parent's tool declarations intact for KV cache prefix matching while blocking nested subagent calls.
 */
function createForkGuardExtension(parentSystemPrompt: string): (pi: ExtensionAPI) => void {
  return (pi: ExtensionAPI) => {
    pi.on("before_agent_start", () => ({
      systemPrompt: parentSystemPrompt,
    }));
    pi.on("tool_call", (event) => {
      if (SUBAGENT_TOOL_NAME_SET.has(event.toolName)) {
        return {
          block: true,
          reason: "Subagents cannot spawn or manage other subagents.",
        };
      }
      return undefined;
    });
  };
}

/**
 * Append placeholder toolResult messages for any unanswered tool calls at the
 * end of the forked branch (for example, the parent's in-flight `subagent` call)
 * without mutating earlier messages in the cached prefix.
 */
function closePendingToolCallsInSession(sessionManager: SessionManager): void {
  const branch = sessionManager.getBranch();
  const answeredIds = new Set<string>();
  let idx = branch.length - 1;
  while (idx >= 0) {
    const entry = branch[idx];
    if (entry?.type !== "message" || entry.message.role !== "toolResult") break;
    answeredIds.add((entry.message as ToolResultMessage).toolCallId);
    idx--;
  }

  const lastEntry = idx >= 0 ? branch[idx] : undefined;
  if (!lastEntry || lastEntry.type !== "message" || lastEntry.message.role !== "assistant") {
    return;
  }

  const assistant = lastEntry.message as AssistantMessage;
  const pendingCalls = assistant.content.filter(
    (block): block is ToolCall => block.type === "toolCall" && !answeredIds.has(block.id),
  );

  const now = Date.now();
  for (const call of pendingCalls) {
    sessionManager.appendMessage({
      role: "toolResult",
      toolCallId: call.id,
      toolName: call.name,
      content: [{ type: "text", text: "[Delegated to this forked subagent.]" }],
      isError: false,
      timestamp: now,
    });
  }
}

export interface ChildSessionOptions {
  model: Model<any> | undefined;
  thinking: ThinkingLevel | undefined;
  inheritContext: boolean;
}

/**
 * Create a child session in the parent's cwd. With `inheritContext`, the
 * parent's current branch, system prompt, and tool declarations are preserved
 * verbatim so the child's first request reuses the parent's KV cache.
 */
export async function createChildSession(
  parent: Pick<ExtensionContext, "cwd" | "model" | "modelRegistry" | "sessionManager" | "getSystemPrompt">,
  opts: ChildSessionOptions,
  parentActiveTools?: readonly string[],
): Promise<AgentSession> {
  const cwd = parent.cwd;
  const agentDir = getAgentDir();
  const parentSessionId = parent.sessionManager.getSessionId();
  const parentSystemPrompt = opts.inheritContext ? parent.getSystemPrompt() : "";
  const entries = opts.inheritContext ? structuredClone(parent.sessionManager.getBranch()) : undefined;
  const sessionManager = SessionManager.inMemory(cwd, { parentSession: parentSessionId }, entries);
  if (opts.inheritContext) {
    closePendingToolCallsInSession(sessionManager);
  }

  const settingsManager = SettingsManager.create(cwd, agentDir);
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noPromptTemplates: true,
    noThemes: true,
    ...(opts.inheritContext
      ? {
          // Keep system prompt byte-identical to parent for KV cache reuse;
          // subagent instructions are injected in the first user prompt instead.
          appendSystemPromptOverride: () => [],
          extensionFactories: [createForkGuardExtension(parentSystemPrompt)],
        }
      : {
          appendSystemPromptOverride: (base) => [...base, CHILD_PROMPT_NOTE],
        }),
  });
  await resourceLoader.reload();

  // Providers registered at runtime (pi.registerProvider) live on the parent's
  // runtime instance only; replay them so the child can use the same models.
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
  });
  const childRegistry = new ModelRegistry(modelRuntime);
  for (const id of parent.modelRegistry.getRegisteredProviderIds()) {
    const native = parent.modelRegistry.getRegisteredNativeProvider(id);
    const config = parent.modelRegistry.getRegisteredProviderConfig(id);
    if (native) childRegistry.registerProvider(native);
    else if (config) childRegistry.registerProvider(id, config);
  }

  const resolvedModel = opts.model ?? parent.model;
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: resolvedModel,
    thinkingLevel: opts.thinking,
    resourceLoader,
    sessionManager,
    settingsManager,
    // Keep tool declarations identical to parent when inheriting context so the
    // tools prefix matches the parent's KV cache; nested calls are blocked at runtime.
    ...(opts.inheritContext ? {} : { excludeTools: SUBAGENT_TOOL_NAMES }),
  });
  if (
    opts.inheritContext &&
    resolvedModel &&
    parent.model &&
    resolvedModel.provider === parent.model.provider &&
    resolvedModel.id === parent.model.id
  ) {
    session.agent.sessionId = parentSessionId;
  }
  try {
    await session.bindExtensions({});
    if (opts.inheritContext && parentActiveTools && parentActiveTools.length > 0) {
      session.setActiveToolsByName([...parentActiveTools]);
    }
  } catch (err) {
    session.dispose();
    throw err;
  }
  return session;
}
