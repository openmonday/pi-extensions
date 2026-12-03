/**
 * child-session.ts — build a child AgentSession for a subagent.
 */

import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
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

const CHILD_PROMPT_NOTE =
  "You are a subagent working on a task delegated by a parent agent. Work autonomously; " +
  "you cannot ask the user questions. Finish with a concise final answer — it is returned to the parent verbatim.";

export interface ChildSessionOptions {
  model: Model<any> | undefined;
  thinking: ThinkingLevel | undefined;
  inheritContext: boolean;
}

/**
 * Create a child session in the parent's cwd. With `inheritContext`, the
 * parent's current branch (messages, compaction summaries) is copied into the
 * child, so it continues from the same conversation.
 */
export async function createChildSession(
  parent: Pick<ExtensionContext, "cwd" | "model" | "modelRegistry" | "sessionManager">,
  opts: ChildSessionOptions,
): Promise<AgentSession> {
  const cwd = parent.cwd;
  const agentDir = getAgentDir();
  const parentSessionId = parent.sessionManager.getSessionId();
  const entries = opts.inheritContext ? structuredClone(parent.sessionManager.getBranch()) : undefined;
  const sessionManager = SessionManager.inMemory(cwd, { parentSession: parentSessionId }, entries);

  const settingsManager = SettingsManager.create(cwd, agentDir);
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noPromptTemplates: true,
    noThemes: true,
    appendSystemPromptOverride: (base) => [...base, CHILD_PROMPT_NOTE],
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

  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: opts.model ?? parent.model,
    thinkingLevel: opts.thinking,
    resourceLoader,
    sessionManager,
    settingsManager,
    excludeTools: SUBAGENT_TOOL_NAMES,
  });
  try {
    await session.bindExtensions({});
  } catch (err) {
    session.dispose();
    throw err;
  }
  return session;
}
