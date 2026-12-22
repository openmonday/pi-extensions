/**
 * child-session.ts — build a child AgentSession for a subagent.
 */

import { join } from "node:path";
import type { AssistantMessage, Model, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  type InlineExtension,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "#src/model";

/** Tools a child must not get, so subagents cannot spawn subagents or rooms. */
export const SUBAGENT_TOOL_NAMES = [
  "subagent",
  "get_subagent_result",
  "steer_subagent",
  "discuss",
  "get_room",
  "steer_room",
];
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

export const WILDCARD_ERROR = "Child tools require exact names; wildcard (*) patterns are not supported.";

const MCP_RESOURCE_TOOL_NAMES = new Set([
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);

function isMcpToolName(name: string): boolean {
  return name.startsWith("mcp__") || MCP_RESOURCE_TOOL_NAMES.has(name);
}

/**
 * Runtime guard for child sessions:
 * 1. Optionally forces an exact systemPrompt (for KV-cache-preserving forks or custom prompt presets).
 * 2. Blocks nested subagent/room management tool calls.
 * 3. Optionally enforces a tool allowlist (distinguishing active declarations vs permitted execution tools).
 */
function createChildGuardExtension(opts: {
  isCancelled?: () => boolean;
  liveTools?: () => readonly ParentToolInfo[];
  forceSystemPrompt?: string;
  /** Tools that should remain active on the model's direct tool list. */
  activeToolsAllowlist?: ReadonlySet<string>;
  /** Tools permitted to execute (including indirect codemode/tool_search targets). */
  executableToolsAllowlist?: ReadonlySet<string>;
}): (pi: ExtensionAPI) => void {
  return (pi: ExtensionAPI) => {
    pi.on("before_agent_start", (event) => {
      if (opts.activeToolsAllowlist) {
        const active = pi
          .getAllTools()
          .map((t) => t.name)
          .filter((name) => opts.activeToolsAllowlist!.has(name));
        pi.setActiveTools(active);
        event.systemPromptOptions.selectedTools = active;
      }
      if (opts.forceSystemPrompt !== undefined) {
        return { systemPrompt: opts.forceSystemPrompt };
      }
      return undefined;
    });
    pi.on("tool_call", (event) => {
      if (opts.isCancelled?.()) return { block: true, reason: "Child run cancelled." };
      if (SUBAGENT_TOOL_NAME_SET.has(event.toolName)) {
        return {
          block: true,
          reason: "Subagents cannot spawn or manage other subagents or discussion rooms.",
        };
      }
      if (opts.executableToolsAllowlist && !opts.executableToolsAllowlist.has(event.toolName) &&
          !opts.liveTools?.().some((t) => t.name === event.toolName &&
            (t.exposure === "deferred" || t.exposure === "codemode"))) {
        return {
          block: true,
          reason: `Tool "${event.toolName}" is not enabled for this subagent.`,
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
  const branch = sessionManager.getBranch().filter((entry) => entry.type === "message");
  const answeredIds = new Set<string>();
  let idx = branch.length - 1;
  while (idx >= 0) {
    const entry = branch[idx];
    if (entry?.type !== "message" || entry.message.role !== "toolResult") break;
    answeredIds.add((entry.message as ToolResultMessage).toolCallId);
    idx--;
  }

  const lastEntry = idx >= 0 ? branch[idx] : undefined;
  if (lastEntry?.type !== "message" || lastEntry.message.role !== "assistant") {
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

/**
 * Cleanly tear down a child session: emit bounded `session_shutdown` (so extensions
 * such as MCP close connections), always cancel the fallback timer, then dispose.
 */
export async function shutdownAndDisposeSession(session: AgentSession, timeoutMs = 5000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (session.hasExtensionHandlers("session_shutdown")) {
      await Promise.race([
        session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    }
  } catch {
    // A failing child extension must not block teardown.
  } finally {
    if (timer) clearTimeout(timer);
    session.dispose();
  }
}

export interface ParentToolInfo {
  name: string;
  exposure?: string;
}

export interface ParentCommandInfo {
  name: string;
  source: string;
  sourcePath?: string;
  sourceKind?: string;
}

export interface ParentToolSnapshot {
  liveTools?: () => readonly ParentToolInfo[];
  activeTools?: readonly string[];
  /** Registered parent tools with exposure metadata (used to preserve exact indirect-callable semantics). */
  allTools?: readonly ParentToolInfo[];
  /** Legacy list of registered parent tool names (treated as direct exposure when `allTools` is absent). */
  allToolNames?: readonly string[];
  /** Slash commands with provenance metadata on the parent (to detect built-in `builtin:mcp`). */
  commands?: readonly ParentCommandInfo[];
}
export interface ChildSessionOptions {
  isCancelled?: () => boolean;
  model: Model<any> | undefined;
  thinking: ThinkingLevel | undefined;
  inheritContext: boolean;
  /** Optional explicit system prompt override (e.g. from a mode preset). */
  systemPromptOverride?: string;
  /** Optional explicit tool allowlist (e.g. from a mode preset or `tools` param). */
  allowedTools?: readonly string[];
  /** Optional child-only custom tools (e.g. `post_room` for discussion participants). */
  customTools?: ToolDefinition<any, any>[];
  /** Optional replacement for CHILD_PROMPT_NOTE when using Pi's native prompt. */
  promptNote?: string;
}

/**
 * Create a child session in the parent's cwd. With `inheritContext` (and no
 * prompt/tool override), the parent's current branch, system prompt, and tool
 * declarations are preserved verbatim so the child's first request reuses the
 * parent's KV cache.
 */
export async function createChildSession(
  parent: Pick<ExtensionContext, "cwd" | "model" | "modelRegistry" | "sessionManager" | "getSystemPrompt">,
  opts: ChildSessionOptions,
  parentSnapshot?: ParentToolSnapshot | readonly string[],
): Promise<AgentSession> {
  const snapshot: ParentToolSnapshot = Array.isArray(parentSnapshot)
    ? { activeTools: parentSnapshot as readonly string[] }
    : ((parentSnapshot as ParentToolSnapshot | undefined) ?? {});
  if (opts.allowedTools?.some((name) => name.includes("*"))) throw new Error(WILDCARD_ERROR);
  const parentActiveTools = snapshot.activeTools;
  const cwd = parent.cwd;
  const agentDir = getAgentDir();
  const parentSessionId = parent.sessionManager.getSessionId();
  const hasCustomPrompt = opts.systemPromptOverride !== undefined;
  const hasToolAllowlist = opts.allowedTools !== undefined;
  const hasExtraTools = Boolean(opts.customTools && opts.customTools.length > 0);
  const preserveExactForkPrefix = opts.inheritContext && !hasCustomPrompt && !hasToolAllowlist && !hasExtraTools;

  const parentSystemPrompt = opts.inheritContext && !hasCustomPrompt ? parent.getSystemPrompt() : "";
  const entries = opts.inheritContext ? structuredClone(parent.sessionManager.getBranch()) : undefined;
  const sessionManager = SessionManager.inMemory(cwd, { parentSession: parentSessionId }, entries);
  if (opts.inheritContext) {
    closePendingToolCallsInSession(sessionManager);
  }

  const extraToolNames = opts.customTools?.map((t) => t.name) ?? [];

  // Effective allowlists:
  // - Explicit `allowedTools` (from mode/tools): restricts BOTH active declarations and execution.
  // - Inherited context without explicit `allowedTools`: preserves the parent's active declarations
  //   on the direct tool list while allowing indirect execution of tools registered on the parent
  //   (such as codemode-only or deferred MCP tools) when codemode/tool_search is active.
  const explicitAllowedTools = hasToolAllowlist
    ? new Set([...opts.allowedTools!.filter((name) => !SUBAGENT_TOOL_NAME_SET.has(name)), ...extraToolNames])
    : undefined;

  const inheritedActiveTools =
    !explicitAllowedTools && opts.inheritContext && parentActiveTools !== undefined
      ? new Set([
          ...(preserveExactForkPrefix
            ? parentActiveTools
            : parentActiveTools.filter((name) => !SUBAGENT_TOOL_NAME_SET.has(name))),
          ...extraToolNames,
        ])
      : undefined;

  const parentToolsList: readonly ParentToolInfo[] | undefined = snapshot.allTools
    ? snapshot.allTools
    : snapshot.allToolNames
      ? snapshot.allToolNames.map((name) => ({ name }))
      : undefined;
  const parentAllToolNames = parentToolsList ? new Set(parentToolsList.map((t) => t.name)) : undefined;

  const inheritedSupportsIndirect =
    inheritedActiveTools !== undefined && (inheritedActiveTools.has("codemode") || inheritedActiveTools.has("tool_search"));

  // Pi's callable catalog is: active direct tools + registered `codemode`/`deferred` tools.
  // Never authorize inactive `direct` (or `hidden`) tools solely because they were registered on the parent.
  const inheritedIndirectTools =
    inheritedSupportsIndirect && parentToolsList
      ? parentToolsList
          .filter(
            (t) =>
              (t.exposure === "codemode" || t.exposure === "deferred") && !SUBAGENT_TOOL_NAME_SET.has(t.name),
          )
          .map((t) => t.name)
      : [];

  const inheritedExecutableTools =
    inheritedActiveTools !== undefined
      ? new Set([...inheritedActiveTools, ...inheritedIndirectTools])
      : undefined;

  const activeToolsAllowlist = explicitAllowedTools ?? inheritedActiveTools;
  const executableToolsAllowlist = explicitAllowedTools ?? inheritedExecutableTools;

  const forceSystemPrompt = hasCustomPrompt
    ? opts.systemPromptOverride
    : preserveExactForkPrefix
      ? parentSystemPrompt
      : undefined;

  // Respect parent's runtime built-in availability:
  // - `--no-mcp` removes the built-in `mcp` extension (whose `/mcp` command has sourceInfo.path === "builtin:mcp"
  //   or source === "builtin"). A third-party `-e` extension registering `/mcp` has a different sourcePath/sourceKind.
  // - Disabling codemode/tool-search removes those tools from the parent.
  const mcpDisabledByParent =
    snapshot.commands !== undefined &&
    !snapshot.commands.some(
      (c) =>
        c.source === "extension" &&
        c.name === "mcp" &&
        (c.sourcePath === "builtin:mcp" || c.sourceKind === "builtin"),
    );
  const explicitRequestsMcp =
    explicitAllowedTools !== undefined && [...explicitAllowedTools].some((name) => isMcpToolName(name));
  const allowMcp = !mcpDisabledByParent && (explicitAllowedTools === undefined || explicitRequestsMcp);

  const builtInChildExtensions: InlineExtension[] = [];
  if (parentAllToolNames === undefined || parentAllToolNames.has("codemode")) {
    builtInChildExtensions.push({ name: "codemode", factory: createCodemodeExtension(), replaceable: true, builtin: true });
  }
  if (parentAllToolNames === undefined || parentAllToolNames.has("tool_search")) {
    builtInChildExtensions.push({ name: "tool-search", factory: createToolSearchExtension(), replaceable: true, builtin: true });
  }
  if (allowMcp) {
    builtInChildExtensions.push({ name: "mcp", factory: createMcpExtension(), replaceable: true, builtin: true });
  }

  const guardFactories =
    opts.isCancelled || forceSystemPrompt !== undefined || activeToolsAllowlist !== undefined || executableToolsAllowlist !== undefined || opts.inheritContext
      ? [
          createChildGuardExtension({
            isCancelled: opts.isCancelled,
            liveTools: inheritedSupportsIndirect ? snapshot.liveTools : undefined,
            forceSystemPrompt,
            activeToolsAllowlist,
            executableToolsAllowlist,
          }),
        ]
      : [];

  const extensionFactories = [...builtInChildExtensions, ...guardFactories];

  const settingsManager = SettingsManager.create(cwd, agentDir);
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noPromptTemplates: true,
    noThemes: true,
    ...(allowMcp ? {} : { disabledBuiltinExtensions: ["mcp"] }),
    ...(preserveExactForkPrefix || hasCustomPrompt
      ? {
          appendSystemPromptOverride: () => [],
          extensionFactories,
        }
      : {
          appendSystemPromptOverride: (base) => [...base, opts.promptNote ?? CHILD_PROMPT_NOTE],
          extensionFactories,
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

  // Enforce explicit allowlists at SDK catalog level too (`tools` + `excludeTools`) so
  // `tool_search` cannot advertise unrequested MCP server tools or unrequested MCP resource tools.
  const sdkToolsFilter = explicitAllowedTools ? [...explicitAllowedTools] : undefined;
  const explicitHasMcpServerTools =
    explicitAllowedTools !== undefined &&
    [...explicitAllowedTools].some((t) => t.startsWith("mcp__"));
  const unrequestedMcpResources = explicitAllowedTools
    ? [...MCP_RESOURCE_TOOL_NAMES].filter((name) => !explicitAllowedTools.has(name))
    : [];
  const sdkExcludeTools = preserveExactForkPrefix
    ? undefined
    : explicitAllowedTools
      ? [
          ...SUBAGENT_TOOL_NAMES,
          ...(explicitHasMcpServerTools ? [] : ["mcp__*"]),
          ...unrequestedMcpResources,
        ]
      : SUBAGENT_TOOL_NAMES;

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
    ...(hasExtraTools ? { customTools: opts.customTools } : {}),
    ...(sdkToolsFilter !== undefined ? { tools: sdkToolsFilter } : {}),
    ...(sdkExcludeTools !== undefined ? { excludeTools: sdkExcludeTools } : {}),
  });
  if (
    preserveExactForkPrefix &&
    resolvedModel &&
    parent.model &&
    resolvedModel.provider === parent.model.provider &&
    resolvedModel.id === parent.model.id
  ) {
    session.agent.sessionId = parentSessionId;
  }
  try {
    await session.bindExtensions({});
    // If an explicit allowlist requests specific MCP server or MCP resource tools whose servers
    // connect asynchronously, wait briefly for them to register AND verify they are usable (not hidden).
    const wantedExplicitMcp = explicitAllowedTools
      ? [...explicitAllowedTools].filter((name) => isMcpToolName(name))
      : [];
    if (wantedExplicitMcp.length > 0) {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const byName = new Map(session.getAllTools().map((t) => [t.name, t]));
        if (wantedExplicitMcp.every((name) => byName.has(name))) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const byName = new Map(session.getAllTools().map((t) => [t.name, t]));
      const missing = wantedExplicitMcp.filter((name) => !byName.has(name));
      if (missing.length > 0) {
        throw new Error(`Explicitly requested MCP tool(s) unavailable after startup: ${missing.join(", ")}`);
      }
      const hidden = wantedExplicitMcp.filter((name) => byName.get(name)?.exposure === "hidden");
      if (hidden.length > 0) {
        throw new Error(`Explicitly requested MCP tool(s) are configured as hidden and cannot be used: ${hidden.join(", ")}`);
      }
    }
    if (activeToolsAllowlist) {
      const available = new Set(session.getAllTools().map((t) => t.name));
      session.setActiveToolsByName([...activeToolsAllowlist].filter((name) => available.has(name)));
    }
    // Verify explicitly requested MCP tools are actually reachable by the child (active or callable via codemode/tool_search).
    if (wantedExplicitMcp.length > 0) {
      const activeSet = new Set(session.getActiveToolNames());
      const callableSet = new Set(session.getCallableToolNames());
      const canUseIndirect = activeSet.has("codemode") || activeSet.has("tool_search");
      const unreachable = wantedExplicitMcp.filter(
        (name) => !activeSet.has(name) && !(canUseIndirect && callableSet.has(name)),
      );
      if (unreachable.length > 0) {
        throw new Error(`Explicitly requested MCP tool(s) could not be activated: ${unreachable.join(", ")}`);
      }
    }
  } catch (err) {
    await shutdownAndDisposeSession(session);
    throw err;
  }
  return session;
}
