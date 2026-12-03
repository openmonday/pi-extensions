/**
 * tools.ts — the subagent, get_subagent_result and steer_subagent tools.
 */

import type { AgentToolResult, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { createChildSession } from "#src/child-session";
import { formatReport, progressLine } from "#src/format";
import type { SubagentManager } from "#src/manager";
import { isThinkingLevel, resolveModel, THINKING_LEVELS } from "#src/model";
import type { SessionFactory, Subagent } from "#src/subagent";

export interface Details {
  line?: string;
}

const text = (msg: string, line?: string): AgentToolResult<Details> => ({
  content: [{ type: "text", text: msg }],
  details: { line },
});

/** Seam for tests: how a child session is created from the calling context. */
export type ChildSessionFactory = (ctx: ExtensionToolContext) => SessionFactory;

const defaultFactory: ChildSessionFactory = (ctx) => (opts) => createChildSession(ctx, opts);

/** Await the agent while streaming progress; Esc (signal) aborts the child. */
async function runForeground(
  agent: Subagent,
  signal: AbortSignal | undefined,
  onUpdate: ((r: AgentToolResult<Details>) => void) | undefined,
): Promise<AgentToolResult<Details>> {
  const onAbort = () => agent.abort();
  if (signal?.aborted) agent.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const update = () => onUpdate?.(text(`Running…`, progressLine(agent)));
  const unsubscribe = agent.onChange(update);
  update();
  try {
    await agent.done;
  } finally {
    unsubscribe();
    signal?.removeEventListener("abort", onAbort);
  }
  agent.delivered = true;
  return text(formatReport(agent), progressLine(agent));
}

function renderResult(result: AgentToolResult<unknown>, expanded: boolean) {
  const body = result.content[0]?.type === "text" ? result.content[0].text : "";
  const line = (result.details as Details | undefined)?.line;
  if (!line) return new Text(body, 0, 0);
  return new Text(expanded ? `${line}\n\n${body}` : line, 0, 0);
}

export function createSubagentTool(manager: SubagentManager, factory: ChildSessionFactory = defaultFactory) {
  return defineTool({
    name: "subagent",
    label: "Subagent",
    promptSnippet: "Delegate a task to a subagent; run several in parallel in the background.",
    description:
      "Run a task in a subagent with its own fresh session (or, with inherit_context, a fork of this conversation). " +
      "By default the call blocks until the subagent finishes and returns its final answer. " +
      "With run_in_background: true it returns an id immediately and the result arrives later as a notification, " +
      "so you can keep working or talking to the user; use get_subagent_result to check on it. " +
      "Use resume with an id to continue a finished subagent with its context intact.",
    parameters: Type.Object({
      prompt: Type.String({
        description: "The complete task. A fresh subagent sees nothing of this conversation unless inherit_context is set.",
      }),
      description: Type.String({ description: "3-5 word label shown in the UI." }),
      model: Type.Optional(
        Type.String({ description: 'Model override: "provider/modelId" or a fuzzy name such as "haiku". Defaults to the current model.' }),
      ),
      thinking: Type.Optional(Type.String({ description: `Thinking level: ${THINKING_LEVELS.join(", ")}.` })),
      inherit_context: Type.Optional(Type.Boolean({ description: "Fork this conversation into the subagent." })),
      run_in_background: Type.Optional(
        Type.Boolean({ description: "Return an id immediately; a notification arrives on completion." }),
      ),
      resume: Type.Optional(Type.String({ description: "Id of a finished subagent to continue with this prompt." })),
    }),

    renderCall(args, theme) {
      const bg = args.run_in_background ? theme.fg("muted", " (background)") : "";
      return new Text(`${theme.fg("toolTitle", theme.bold("Subagent"))} ${theme.fg("muted", args.description ?? "")}${bg}`, 0, 0);
    },

    renderResult(result, { expanded }) {
      return renderResult(result, expanded);
    },

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const background = params.run_in_background === true;

      let agent: Subagent;
      if (params.resume) {
        const resumed = manager.resume(params.resume, params.prompt, background);
        if (typeof resumed === "string") return text(resumed);
        agent = resumed;
      } else {
        if (params.thinking !== undefined && !isThinkingLevel(params.thinking)) {
          return text(`Invalid thinking level "${params.thinking}". Use one of: ${THINKING_LEVELS.join(", ")}.`);
        }
        let model = ctx.model;
        if (params.model) {
          const resolved = resolveModel(params.model, ctx.modelRegistry);
          if (typeof resolved === "string") return text(resolved);
          model = resolved;
        }
        agent = manager.spawn({
          description: params.description,
          prompt: params.prompt,
          model,
          thinking: params.thinking as Parameters<SessionFactory>[0]["thinking"],
          inheritContext: params.inherit_context === true,
          background,
          createSession: factory(ctx),
        });
      }

      if (background) {
        return text(
          `Subagent ${agent.id} started in the background (${agent.description}). ` +
            "You will be notified when it finishes; get_subagent_result checks on it.",
          progressLine(agent),
        );
      }
      return runForeground(agent, signal, onUpdate);
    },
  });
}

export function createGetResultTool(manager: SubagentManager) {
  return defineTool({
    name: "get_subagent_result",
    label: "Subagent result",
    description:
      "Check a subagent's status and result. Returns immediately by default; set wait: true to block until it finishes (up to timeout_seconds).",
    parameters: Type.Object({
      id: Type.String({ description: "The subagent id." }),
      wait: Type.Optional(Type.Boolean({ description: "Block until the subagent finishes. Default false." })),
      timeout_seconds: Type.Optional(
        Type.Number({ description: "Maximum wait when wait is true. Default 300.", minimum: 1 }),
      ),
    }),

    renderResult(result, { expanded }) {
      return renderResult(result, expanded);
    },

    async execute(_toolCallId, params, signal) {
      const agent = manager.get(params.id);
      if (!agent) return text(`No subagent with id "${params.id}" in this session.`);
      if (params.wait && agent.isRunning) {
        await waitFor(agent.done, (params.timeout_seconds ?? 300) * 1000, signal);
      }
      if (!agent.isRunning) agent.delivered = true;
      return text(formatReport(agent), progressLine(agent));
    },
  });
}

/** Resolve when `promise` settles, the timeout elapses, or the signal aborts. */
async function waitFor(promise: Promise<void>, ms: number, signal: AbortSignal | undefined): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
        onAbort = resolve;
        signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

export function createSteerTool(manager: SubagentManager) {
  return defineTool({
    name: "steer_subagent",
    label: "Steer subagent",
    description: "Send a message to a running subagent; it sees it after its current tool call.",
    parameters: Type.Object({
      id: Type.String({ description: "The subagent id." }),
      message: Type.String({ description: "The message to deliver." }),
    }),
    async execute(_toolCallId, params) {
      const agent = manager.get(params.id);
      if (!agent) return text(`No subagent with id "${params.id}" in this session.`);
      const ok = await agent.steer(params.message);
      return text(ok ? `Message delivered to subagent ${agent.id}.` : `Subagent ${agent.id} is not running.`);
    },
  });
}
