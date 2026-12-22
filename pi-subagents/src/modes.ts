/**
 * modes.ts — optional discovery of mode presets via Pi's generic `pi.events` bus.
 *
 * When a mode provider listens on `"modes:list"`, subagents and discussion
 * participants can reference configured presets by name without any hard
 * dependency on another extension.
 */

import { isThinkingLevel, type ThinkingLevel } from "#src/model";

export interface ModePreset {
  model?: string;
  thinkingLevel?: ThinkingLevel;
  description?: string;
  prompt?: string;
  tools?: string[];
}

export interface ModeEventBus {
  emit(channel: string, data: unknown): void;
}

/** Query available mode presets over Pi's shared event bus (empty if none registered). */
export function queryModePresets(events?: ModeEventBus): Map<string, ModePreset> {
  const result = new Map<string, ModePreset>();
  if (!events || typeof events.emit !== "function") return result;

  try {
    events.emit("modes:list", (raw: unknown) => {
      if (!(raw instanceof Map)) return;
      for (const [name, value] of raw.entries()) {
        if (typeof name !== "string" || !name || !value || typeof value !== "object") continue;
        const spec = value as Record<string, unknown>;
        const preset: ModePreset = {};
        if (typeof spec.model === "string" && spec.model.trim()) preset.model = spec.model.trim();
        if (isThinkingLevel(spec.thinkingLevel)) preset.thinkingLevel = spec.thinkingLevel;
        if (typeof spec.description === "string" && spec.description.trim()) preset.description = spec.description.trim();
        if (typeof spec.prompt === "string") preset.prompt = spec.prompt;
        if (spec.tools !== undefined) {
          // Fail closed: reject the preset if an explicit tools restriction is malformed.
          if (!Array.isArray(spec.tools) || spec.tools.some((t) => typeof t !== "string" || !t.trim())) {
            continue;
          }
          preset.tools = [...new Set(spec.tools)];
        }
        result.set(name, preset);
      }
    });
  } catch {
    // A faulty third-party listener must never break subagents.
  }
  return result;
}

/** Format a compact guideline listing discovered modes for the parent model. */
export function formatModePresetsGuideline(presets: ReadonlyMap<string, ModePreset>): string | undefined {
  if (presets.size === 0) return undefined;
  const items: string[] = [];
  for (const [name, p] of presets) {
    const meta = [p.model, p.thinkingLevel, p.tools ? `${p.tools.length} tools` : "native tools"].filter(Boolean).join(", ");
    items.push(`${name}${meta ? ` (${meta})` : ""}`);
  }
  return `Available presets for subagent / discuss \`mode\`: ${items.join("; ")}.`;
}
