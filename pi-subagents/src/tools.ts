/**
 * tools.ts — subagent and discussion room tools:
 *   subagent, get_subagent_result, steer_subagent,
 *   discuss, get_room, steer_room.
 */

import type { Model } from "@earendil-works/pi-ai";
import type { AgentToolResult, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createChildSession, WILDCARD_ERROR } from "#src/child-session";
import {
  type AgentDetails,
  agentDetails,
  formatReport,
  formatRoomReport,
  type RoomDetails,
  type RoomMessageDetails,
  roomDetails,
} from "#src/format";
import type { SubagentManager } from "#src/manager";
import { isThinkingLevel, resolveModel, THINKING_LEVELS, type ThinkingLevel } from "#src/model";
import type { ModePreset } from "#src/modes";
import type { RoomParticipantConfig, SubagentRoom } from "#src/room";
import type { SessionFactory, Subagent } from "#src/subagent";
import { renderRoomResult, renderSelfShellCall, renderSubagentResult, type ToolRenderContextLike } from "#src/ui";

export type Details = Partial<AgentDetails> | Partial<RoomDetails> | RoomMessageDetails;

const RESERVED_PARTICIPANT_NAMES = new Set(["all", "lead", "user", "room"]);
const VALID_PARTICIPANT_NAME_RE = /^[\w-]+$/;

const text = (msg: string, details: Details = {}): AgentToolResult<Details> => ({
  content: [{ type: "text", text: msg }],
  details,
});

/** Seam for tests: how a child session is created from the calling context. */
export type ChildSessionFactory = (ctx: ExtensionToolContext) => SessionFactory;
/** Seam for tests / runtime: query optional mode presets. */
export type ModePresetProvider = () => ReadonlyMap<string, ModePreset>;

const defaultFactory: ChildSessionFactory = (ctx) => (opts) => createChildSession(ctx, opts);
const emptyModes: ModePresetProvider = () => new Map();

interface ResolvedChildConfig {
  model: Model<any> | undefined;
  thinking: ThinkingLevel | undefined;
  systemPromptOverride?: string;
  allowedTools?: readonly string[];
  mode?: string;
}

function resolveChildConfig(
  spec: { mode?: string; model?: string; thinking?: string; tools?: string[] },
  ctx: ExtensionToolContext,
  getModes: ModePresetProvider,
): ResolvedChildConfig | string {
  let preset: ModePreset | undefined;
  if (spec.mode) {
    const modes = getModes();
    preset = modes.get(spec.mode);
    if (!preset) {
      if (modes.size === 0) {
        return `Unknown mode "${spec.mode}" (no mode presets are registered in this session). Specify model/tools directly instead.`;
      }
      return `Unknown mode "${spec.mode}". Available modes: ${[...modes.keys()].join(", ")}.`;
    }
  }

  const rawThinking = spec.thinking ?? preset?.thinkingLevel;
  if (rawThinking !== undefined && !isThinkingLevel(rawThinking)) {
    return `Invalid thinking level "${rawThinking}". Use one of: ${THINKING_LEVELS.join(", ")}.`;
  }

  let model = ctx.model;
  const rawModel = spec.model ?? preset?.model;
  if (rawModel) {
    const resolved = resolveModel(rawModel, ctx.modelRegistry);
    if (typeof resolved === "string") return resolved;
    model = resolved;
  }

  const allowedTools = spec.tools !== undefined ? [...new Set(spec.tools)] : preset?.tools ? [...preset.tools] : undefined;

  if (allowedTools?.some((name) => name.includes("*"))) return WILDCARD_ERROR;
  return {
    model,
    thinking: rawThinking as ThinkingLevel | undefined,
    ...(preset?.prompt !== undefined ? { systemPromptOverride: preset.prompt } : {}),
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    ...(spec.mode ? { mode: spec.mode } : {}),
  };
}

/**
 * Await a foreground agent while streaming progress.
 * - Esc (`signal`) aborts the child.
 * - User steering (`manager.yieldWaiters()`) gracefully moves the child to the
 *   background without interrupting it so the parent can respond immediately.
 */
async function runForeground(
  manager: SubagentManager,
  agent: Subagent,
  signal: AbortSignal | undefined,
  onUpdate: ((r: AgentToolResult<Details>) => void) | undefined,
): Promise<AgentToolResult<Details>> {
  const onAbort = () => agent.abort();
  if (signal?.aborted) agent.abort();
  signal?.addEventListener("abort", onAbort, { once: true });

  let yielded = false;
  let resolveYield!: () => void;
  const yieldPromise = new Promise<void>((resolve) => {
    resolveYield = resolve;
  });
  const unregisterWaiter = manager.registerWaiter(() => {
    if (!agent.isRunning) return;
    yielded = true;
    resolveYield();
  });

  const update = () => onUpdate?.(text("Running…", agentDetails(agent)));
  const unsubscribe = agent.onChange(update);
  update();
  try {
    await Promise.race([agent.done, yieldPromise]);
  } finally {
    unregisterWaiter();
    unsubscribe();
    signal?.removeEventListener("abort", onAbort);
  }

  if (yielded && agent.isRunning) {
    agent.moveToBackground("user_message");
    return text(formatReport(agent, { yieldedForUser: true }), agentDetails(agent, true));
  }

  agent.markDelivered();
  return text(formatReport(agent), agentDetails(agent));
}

async function runForegroundRoom(
  manager: SubagentManager,
  room: SubagentRoom,
  signal: AbortSignal | undefined,
  onUpdate: ((r: AgentToolResult<Details>) => void) | undefined,
): Promise<AgentToolResult<Details>> {
  const onAbort = () => room.abort();
  if (signal?.aborted) room.abort();
  signal?.addEventListener("abort", onAbort, { once: true });

  let yielded = false;
  let resolveYield!: () => void;
  const yieldPromise = new Promise<void>((resolve) => {
    resolveYield = resolve;
  });
  const unregisterWaiter = manager.registerWaiter(() => {
    if (!room.isRunning) return;
    yielded = true;
    resolveYield();
  });

  const update = () => onUpdate?.(text("Discussing…", roomDetails(room)));
  const unsubscribe = room.onChange(update);
  update();
  try {
    await Promise.race([room.done, yieldPromise]);
  } finally {
    unregisterWaiter();
    unsubscribe();
    signal?.removeEventListener("abort", onAbort);
  }

  if (yielded && room.isRunning) {
    room.moveToBackground("user_message");
    return text(formatRoomReport(room, { yieldedForUser: true }), roomDetails(room, true));
  }

  room.markDelivered();
  return text(formatRoomReport(room), roomDetails(room));
}

/**
 * Resolve when `promise` settles, the timeout elapses, the signal aborts, or the user steers.
 * Returns `true` when interrupted specifically by a user steer.
 */
async function waitFor(
  manager: SubagentManager,
  promise: Promise<void>,
  ms: number,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (signal?.aborted) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let unregisterWaiter: (() => void) | undefined;
  let yielded = false;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
        onAbort = resolve;
        signal?.addEventListener("abort", onAbort, { once: true });
        unregisterWaiter = manager.registerWaiter(() => {
          yielded = true;
          resolve();
        });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    unregisterWaiter?.();
  }
  return yielded;
}

// ── Single subagent tools ────────────────────────────────────────────────────

export function createSubagentTool(
  manager: SubagentManager,
  factory: ChildSessionFactory = defaultFactory,
  getModes: ModePresetProvider = emptyModes,
) {
  return defineTool({
    name: "subagent",
    label: "Subagent",
    promptSnippet: "Delegate a task to a subagent; run several in parallel in the background.",
    description:
      "Run a task in a subagent with its own fresh session (or, with inherit_context, a fork of this conversation). " +
      "By default the call blocks until the subagent finishes and returns its final answer " +
      "(if the user sends a message while waiting, the subagent automatically moves to the background so you can reply right away). " +
      "With run_in_background: true it returns an id immediately and the result arrives later as a notification, " +
      "so you can keep working or talking to the user; use get_subagent_result to check on it. " +
      "Use resume with an id to continue a finished subagent with its context intact.",
    renderShell: "self",
    parameters: Type.Object({
      prompt: Type.String({
        description: "The complete task. A fresh subagent sees nothing of this conversation unless inherit_context is set.",
      }),
      description: Type.String({ description: "3-5 word label shown in the UI." }),
      mode: Type.Optional(
        Type.String({ description: "Optional mode preset name (reuses configured model, thinking, prompt, and tools)." }),
      ),
      model: Type.Optional(
        Type.String({ description: 'Model override: "provider/modelId" or a fuzzy name such as "haiku". Defaults to mode/current model.' }),
      ),
      thinking: Type.Optional(Type.String({ description: `Thinking level: ${THINKING_LEVELS.join(", ")}.` })),
      tools: Type.Optional(
        Type.Array(Type.String(), { description: "Optional explicit tool allowlist for the subagent." }),
      ),
      inherit_context: Type.Optional(Type.Boolean({ description: "Fork this conversation into the subagent." })),
      run_in_background: Type.Optional(
        Type.Boolean({ description: "Return an id immediately; a notification arrives on completion." }),
      ),
      resume: Type.Optional(Type.String({ description: "Id of a finished subagent to continue with this prompt." })),
    }),

    renderCall(args, theme, context) {
      const label = args.resume ? `resume ${args.resume}` : (args.description ?? "");
      const badges = [
        args.run_in_background ? "background" : "",
        args.mode ? args.mode : "",
        args.model ? args.model : "",
        args.thinking ? args.thinking : "",
        args.inherit_context ? "forked" : "",
      ].filter(Boolean);
      const detail = badges.length > 0 ? ` (${badges.join(" · ")})` : undefined;
      return renderSelfShellCall("Subagent", label, detail, theme, context as ToolRenderContextLike | undefined);
    },

    renderResult(result, options, theme, context) {
      return renderSubagentResult(result, options, theme, context as ToolRenderContextLike | undefined);
    },

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const background = params.run_in_background === true;

      let agent: Subagent;
      if (params.resume) {
        const resumed = manager.resume(params.resume, params.prompt, background);
        if (typeof resumed === "string") return text(resumed);
        agent = resumed;
      } else {
        const resolved = resolveChildConfig(
          { mode: params.mode, model: params.model, thinking: params.thinking, tools: params.tools },
          ctx,
          getModes,
        );
        if (typeof resolved === "string") return text(resolved);
        agent = manager.spawn({
          description: params.description,
          prompt: params.prompt,
          model: resolved.model,
          thinking: resolved.thinking,
          inheritContext: params.inherit_context === true,
          systemPromptOverride: resolved.systemPromptOverride,
          allowedTools: resolved.allowedTools,
          background,
          createSession: factory(ctx),
        });
      }

      if (background) {
        return text(
          `Subagent ${agent.id} started in the background (${agent.description}). ` +
            "You will be notified when it finishes; get_subagent_result checks on it.",
          agentDetails(agent, true),
        );
      }
      return runForeground(manager, agent, signal, onUpdate);
    },
  });
}

export function createGetResultTool(manager: SubagentManager) {
  return defineTool({
    name: "get_subagent_result",
    label: "Subagent result",
    description:
      "Check a subagent's status and result. Returns immediately by default; set wait: true to block until it finishes (up to timeout_seconds, or earlier if the user sends a message).",
    renderShell: "self",
    parameters: Type.Object({
      id: Type.String({ description: "The subagent id." }),
      wait: Type.Optional(Type.Boolean({ description: "Block until the subagent finishes. Default false." })),
      timeout_seconds: Type.Optional(
        Type.Number({ description: "Maximum wait when wait is true. Default 300.", minimum: 1 }),
      ),
    }),

    renderCall(args, theme, context) {
      return renderSelfShellCall(
        "Subagent Result",
        args.id ?? "",
        args.wait ? " (wait)" : undefined,
        theme,
        context as ToolRenderContextLike | undefined,
      );
    },

    renderResult(result, options, theme, context) {
      return renderSubagentResult(result, options, theme, context as ToolRenderContextLike | undefined);
    },

    async execute(_toolCallId, params, signal, onUpdate) {
      const agent = manager.get(params.id);
      if (!agent) return text(`No subagent with id "${params.id}" in this session.`);
      let yielded = false;
      if (params.wait && agent.isRunning) {
        const update = () => onUpdate?.(text("Running…", agentDetails(agent)));
        const unsubscribe = agent.onChange(update);
        update();
        try {
          yielded = await waitFor(manager, agent.done, (params.timeout_seconds ?? 300) * 1000, signal);
        } finally {
          unsubscribe();
        }
      }
      if (!agent.isRunning) agent.markDelivered();
      return text(formatReport(agent, { yieldedForUser: yielded && agent.isRunning }), agentDetails(agent));
    },
  });
}

export function createSteerTool(manager: SubagentManager) {
  return defineTool({
    name: "steer_subagent",
    label: "Steer subagent",
    description: "Send a message to a running subagent; it sees it after its current tool call.",
    renderShell: "self",
    parameters: Type.Object({
      id: Type.String({ description: "The subagent id." }),
      message: Type.String({ description: "The message to deliver." }),
    }),

    renderCall(args, theme, context) {
      const preview = args.message ? args.message.replace(/\s+/g, " ").trim().slice(0, 60) : "";
      const detail = preview ? ` · ${preview}${args.message && args.message.length > 60 ? "…" : ""}` : undefined;
      return renderSelfShellCall("Steer Subagent", args.id ?? "", detail, theme, context as ToolRenderContextLike | undefined);
    },

    renderResult(result, options, theme, context) {
      return renderSubagentResult(result, options, theme, context as ToolRenderContextLike | undefined);
    },

    async execute(_toolCallId, params) {
      const agent = manager.get(params.id);
      if (!agent) return text(`No subagent with id "${params.id}" in this session.`);
      const ok = await agent.steer(params.message);
      return text(ok ? `Message delivered to subagent ${agent.id}.` : `Subagent ${agent.id} is not running.`);
    },
  });
}

// ── Discussion room tools ────────────────────────────────────────────────────

const ParticipantSchema = Type.Object({
  name: Type.String({
    description: 'Short unique handle used for @mentions (letters, digits, "_", "-"), e.g. "coder", "architect", or "reviewer".',
  }),
  role: Type.String({
    description:
      "Free-form responsibility injected into this participant's room prompt (not a fixed enum), e.g. implementer (edits code & runs tests), critical code reviewer, architect, or security auditor.",
  }),
  mode: Type.Optional(
    Type.String({ description: "Optional mode preset name (reuses configured model, thinking, prompt, and tools)." }),
  ),
  model: Type.Optional(
    Type.String({ description: 'Model override: "provider/modelId" or fuzzy name. Overrides mode/default model.' }),
  ),
  thinking: Type.Optional(Type.String({ description: `Thinking level: ${THINKING_LEVELS.join(", ")}.` })),
  tools: Type.Optional(
    Type.Array(Type.String(), { description: "Optional explicit tool allowlist for this participant." }),
  ),
  inherit_context: Type.Optional(
    Type.Boolean({ description: "Fork the parent conversation into this participant (great for same-model KV cache reuse)." }),
  ),
});

export function createDiscussTool(
  manager: SubagentManager,
  factory: ChildSessionFactory = defaultFactory,
  getModes: ModePresetProvider = emptyModes,
) {
  return defineTool({
    name: "discuss",
    label: "Discuss",
    promptSnippet:
      "Run 2+ subagents in a shared room for design debates or implementer-plus-reviewer coding loops until consensus.",
    description:
      "Start a multi-subagent collaboration room where 2 or more named subagents (often different models or modes) " +
      "work together on a shared board via `post_room` until they reach consensus, escalate a decision, or hit max_rounds. " +
      "Supports both design/planning debates (e.g. read-only `plan` mode) and hands-on coding + review loops " +
      "(e.g. one implementer in `code` mode editing files & running tests, paired with a reviewer in `plan` mode inspecting changes and requesting fixes until approved). " +
      "Only the agreed outcome and a concise log are returned to keep your context clean; the first participant starts the loop.",
    renderShell: "self",
    parameters: Type.Object({
      description: Type.String({ description: "Short topic title shown in the UI." }),
      prompt: Type.String({
        description: "The distilled problem brief: goal, constraints, relevant file paths, and acceptance criteria.",
      }),
      participants: Type.Array(ParticipantSchema, {
        description: "At least 2 participants. The first participant opens with the initial proposal.",
        minItems: 2,
      }),
      max_rounds: Type.Optional(
        Type.Number({ description: "Maximum total posts across all participants (default 6, max 20).", minimum: 1, maximum: 20 }),
      ),
      run_in_background: Type.Optional(
        Type.Boolean({ description: "Return the room id immediately; a notification arrives when the discussion settles." }),
      ),
    }),

    renderCall(args, theme, context) {
      const members = Array.isArray(args.participants)
        ? args.participants
            .map((p) => {
              const label = p?.model || p?.mode || p?.name;
              return typeof label === "string" ? label : "";
            })
            .filter(Boolean)
            .join(" ↔ ")
        : "";
      const badges = [
        args.run_in_background ? "background" : "",
        members,
        args.max_rounds ? `max ${args.max_rounds}` : "",
      ].filter(Boolean);
      const detail = badges.length > 0 ? ` (${badges.join(" · ")})` : undefined;
      return renderSelfShellCall("Discuss", args.description ?? "", detail, theme, context as ToolRenderContextLike | undefined);
    },

    renderResult(result, options, theme, context) {
      return renderRoomResult(result, options, theme, context as ToolRenderContextLike | undefined);
    },

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      if (!Array.isArray(params.participants) || params.participants.length < 2) {
        return text("At least 2 participants are required for a discussion room.");
      }

      const seenNames = new Set<string>();
      const resolvedParticipants: RoomParticipantConfig[] = [];
      for (const p of params.participants) {
        const name = p.name.trim();
        if (!name || !VALID_PARTICIPANT_NAME_RE.test(name)) {
          return text(`Invalid participant name "${p.name}". Use letters, digits, "_" or "-".`);
        }
        if (RESERVED_PARTICIPANT_NAMES.has(name.toLowerCase())) {
          return text(`Participant name "${name}" is reserved. Choose another handle.`);
        }
        if (seenNames.has(name)) {
          return text(`Duplicate participant name "${name}". Each participant must have a unique name.`);
        }
        seenNames.add(name);

        const cfg = resolveChildConfig(
          { mode: p.mode, model: p.model, thinking: p.thinking, tools: p.tools },
          ctx,
          getModes,
        );
        if (typeof cfg === "string") return text(`Participant "${name}": ${cfg}`);

        resolvedParticipants.push({
          name,
          role: p.role.trim() || "Collaborator",
          mode: cfg.mode,
          model: cfg.model,
          thinking: cfg.thinking,
          inheritContext: p.inherit_context === true,
          systemPromptOverride: cfg.systemPromptOverride,
          allowedTools: cfg.allowedTools,
        });
      }

      const background = params.run_in_background === true;
      const room = manager.createRoom({
        topic: params.description,
        prompt: params.prompt,
        participants: resolvedParticipants,
        maxRounds: params.max_rounds ?? 6,
        background,
        createSession: factory(ctx),
      });

      if (background) {
        return text(
          `Discussion room ${room.id} started in the background (${room.topic}). ` +
            "You will be notified when it concludes; use get_room to inspect progress or /room to watch live.",
          roomDetails(room, true),
        );
      }
      return runForegroundRoom(manager, room, signal, onUpdate);
    },
  });
}

export function createGetRoomTool(manager: SubagentManager) {
  return defineTool({
    name: "get_room",
    label: "Room status",
    description:
      "Check a discussion room's status, wait for it to conclude, or read a specific post verbatim by message_seq.",
    renderShell: "self",
    parameters: Type.Object({
      id: Type.String({ description: "The discussion room id." }),
      wait: Type.Optional(Type.Boolean({ description: "Block until the room concludes. Default false." })),
      timeout_seconds: Type.Optional(
        Type.Number({ description: "Maximum wait when wait is true. Default 300.", minimum: 1 }),
      ),
      message_seq: Type.Optional(
        Type.Number({ description: "Optional 1-based post number to read verbatim.", minimum: 1 }),
      ),
    }),

    renderCall(args, theme, context) {
      const badges = [
        args.wait ? "wait" : "",
        args.message_seq !== undefined ? `#${args.message_seq}` : "",
      ].filter(Boolean);
      const detail = badges.length > 0 ? ` (${badges.join(" · ")})` : undefined;
      return renderSelfShellCall("Room", args.id ?? "", detail, theme, context as ToolRenderContextLike | undefined);
    },

    renderResult(result, options, theme, context) {
      return renderRoomResult(result, options, theme, context as ToolRenderContextLike | undefined);
    },

    async execute(_toolCallId, params, signal, onUpdate) {
      const room = manager.getRoom(params.id);
      if (!room) return text(`No discussion room with id "${params.id}" in this session.`);

      if (params.message_seq !== undefined) {
        const found = room.messages.some((m) => m.seq === params.message_seq);
        const msgDetails: RoomMessageDetails = {
          kind: "room_message",
          roomId: room.id,
          topic: room.topic,
          seq: params.message_seq,
          found,
        };
        return text(formatRoomReport(room, { messageSeq: params.message_seq }), msgDetails);
      }

      let yielded = false;
      if (params.wait && room.isRunning) {
        const update = () => onUpdate?.(text("Discussing…", roomDetails(room)));
        const unsubscribe = room.onChange(update);
        update();
        try {
          yielded = await waitFor(manager, room.done, (params.timeout_seconds ?? 300) * 1000, signal);
        } finally {
          unsubscribe();
        }
      }
      if (!room.isRunning) room.markDelivered();
      return text(formatRoomReport(room, { yieldedForUser: yielded && room.isRunning }), roomDetails(room));
    },
  });
}

export function createSteerRoomTool(manager: SubagentManager) {
  return defineTool({
    name: "steer_room",
    label: "Steer room",
    description:
      "Send guidance to a running discussion room, or reopen a concluded room with follow-up instructions while preserving every participant's context.",
    renderShell: "self",
    parameters: Type.Object({
      id: Type.String({ description: "The discussion room id." }),
      message: Type.String({ description: "Guidance, decision, or follow-up prompt to inject into the room." }),
      target: Type.Optional(
        Type.String({ description: 'Optional participant name to address directly (defaults to "all").' }),
      ),
      extra_rounds: Type.Optional(
        Type.Number({ description: "Extra posts to allow when reopening a finished room (default 3).", minimum: 1, maximum: 10 }),
      ),
      run_in_background: Type.Optional(
        Type.Boolean({ description: "When reopening a finished room, return immediately instead of waiting." }),
      ),
    }),

    renderCall(args, theme, context) {
      const target = args.target ? `@${args.target}` : "";
      const preview = args.message ? args.message.replace(/\s+/g, " ").trim().slice(0, 50) : "";
      const parts = [target, preview ? `${preview}${args.message && args.message.length > 50 ? "…" : ""}` : ""].filter(Boolean);
      const detail = parts.length > 0 ? ` · ${parts.join(" ")}` : undefined;
      return renderSelfShellCall("Steer Room", args.id ?? "", detail, theme, context as ToolRenderContextLike | undefined);
    },

    renderResult(result, options, theme, context) {
      return renderRoomResult(result, options, theme, context as ToolRenderContextLike | undefined);
    },

    async execute(_toolCallId, params, signal, onUpdate) {
      const room = manager.getRoom(params.id);
      if (!room) return text(`No discussion room with id "${params.id}" in this session.`);

      if (signal?.aborted) {
        return text(`Aborted before steering room ${room.id}.`, roomDetails(room));
      }

      const target = params.target?.trim() || "all";
      if (target !== "all" && !room.members.has(target)) {
        return text(`Unknown participant "${target}" in room ${room.id}. Members: ${room.memberOrder.join(", ")}.`);
      }

      if (room.isRunning) {
        if (room.steer("lead", params.message, target)) {
          return text(
            `Guidance delivered to ${target === "all" ? "all participants" : `@${target}`} in running room ${room.id}.`,
            roomDetails(room),
          );
        }
        // Room was already settling; wait for it to finish (abort-aware) before reopening.
        const yielded = await waitFor(manager, room.done, 30_000, signal);
        if (signal?.aborted) {
          return text(`Aborted before room ${room.id} could be reopened.`, roomDetails(room));
        }
        if (yielded && room.isRunning) {
          return text(
            `Yielded while waiting for room ${room.id} to settle so you can respond to the user; retry steer_room once it finishes.`,
            roomDetails(room),
          );
        }
        if (room.isRunning) {
          return text(
            `Timed out waiting for room ${room.id} to finish settling; retry steer_room once it finishes.`,
            roomDetails(room),
          );
        }
      }

      if (signal?.aborted) {
        return text(`Aborted before room ${room.id} could be reopened.`, roomDetails(room));
      }

      const background = params.run_in_background === true;
      const resumed = manager.continueRoom(room.id, params.message, {
        target,
        extraRounds: params.extra_rounds ?? 3,
        background,
      });
      if (typeof resumed === "string") return text(resumed);

      if (background) {
        return text(`Reopened discussion room ${room.id} in the background.`, roomDetails(room, true));
      }
      return runForegroundRoom(manager, room, signal, onUpdate);
    },
  });
}
