import type { Theme, ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";
import type { PanelAppearance, RgbColor } from "./native-panel.ts";

const ANSI_16: readonly RgbColor[] = [
  [0, 0, 0],
  [205, 49, 49],
  [13, 188, 121],
  [229, 229, 16],
  [36, 114, 200],
  [188, 63, 188],
  [17, 168, 205],
  [229, 229, 229],
  [102, 102, 102],
  [241, 76, 76],
  [35, 209, 139],
  [245, 245, 67],
  [59, 142, 234],
  [214, 112, 214],
  [41, 184, 219],
  [255, 255, 255],
];

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;

function parseIntStrict(raw: string | undefined): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  return Number(raw);
}

function clampByte(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value < 0 || value > 255) return undefined;
  return Math.round(value);
}

export function ansi256ToRgb(index: number): RgbColor | undefined {
  if (!Number.isInteger(index) || index < 0 || index > 255) return undefined;
  if (index < 16) return [...ANSI_16[index]] as RgbColor;
  if (index < 232) {
    const offset = index - 16;
    const r = Math.floor(offset / 36);
    const g = Math.floor((offset % 36) / 6);
    const b = offset % 6;
    return [CUBE_LEVELS[r], CUBE_LEVELS[g], CUBE_LEVELS[b]];
  }
  const gray = 8 + (index - 232) * 10;
  return [gray, gray, gray];
}

/** Parse the first foreground or background SGR color from an ANSI escape string. */
export function parseAnsiRgb(ansi: string | undefined, slot: "fg" | "bg"): RgbColor | undefined {
  if (!ansi) return undefined;
  const extended = slot === "fg" ? 38 : 48;
  const baseNormal = slot === "fg" ? 30 : 40;
  const baseBright = slot === "fg" ? 90 : 100;
  const pattern = /\x1b\[([0-9;:]*)m/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(ansi)) !== null) {
    const raw = match[1];
    if (!raw) continue;
    // Handle colon-separated subparameters (e.g. 38:2::r:g:b or 38:5:n) as well as semicolons.
    const parts = raw.split(";");
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part.includes(":")) {
        const sub = part.split(":").map(s => parseIntStrict(s));
        if (sub[0] === extended && sub[1] === 5 && sub[2] !== undefined) {
          const rgb = ansi256ToRgb(sub[2]);
          if (rgb) return rgb;
        } else if (sub[0] === extended && sub[1] === 2) {
          // Both 38:2:r:g:b and 38:2:cs:r:g:b forms exist in the wild.
          const start = sub.length >= 6 ? 3 : 2;
          const r = clampByte(sub[start]), g = clampByte(sub[start + 1]), b = clampByte(sub[start + 2]);
          if (r !== undefined && g !== undefined && b !== undefined) return [r, g, b];
        }
        continue;
      }
      const code = parseIntStrict(part);
      if (code === undefined) continue;
      if (code === 38 || code === 48) {
        const mode = parseIntStrict(parts[i + 1]);
        if (mode === 5) {
          const idx = parseIntStrict(parts[i + 2]);
          if (code === extended && idx !== undefined) {
            const rgb = ansi256ToRgb(idx);
            if (rgb) return rgb;
          }
          i += 2;
        } else if (mode === 2) {
          const r = clampByte(parseIntStrict(parts[i + 2]));
          const g = clampByte(parseIntStrict(parts[i + 3]));
          const b = clampByte(parseIntStrict(parts[i + 4]));
          if (code === extended && r !== undefined && g !== undefined && b !== undefined) return [r, g, b];
          i += 4;
        }
      } else if (code >= baseNormal && code <= baseNormal + 7) {
        return [...ANSI_16[code - baseNormal]] as RgbColor;
      } else if (code >= baseBright && code <= baseBright + 7) {
        return [...ANSI_16[code - baseBright + 8]] as RgbColor;
      }
    }
  }
  return undefined;
}

export type ThemeLike = Partial<Pick<Theme, "fg" | "bg" | "getFgAnsi" | "getBgAnsi">>;

function readFg(theme: ThemeLike | undefined, token: ThemeColor): RgbColor | undefined {
  if (!theme) return undefined;
  try {
    const ansi = typeof theme.getFgAnsi === "function"
      ? theme.getFgAnsi(token)
      : typeof theme.fg === "function"
        ? theme.fg(token, "")
        : undefined;
    return parseAnsiRgb(ansi, "fg");
  } catch {
    return undefined;
  }
}

function readBg(theme: ThemeLike | undefined, token: ThemeBg): RgbColor | undefined {
  if (!theme) return undefined;
  try {
    const ansi = typeof theme.getBgAnsi === "function"
      ? theme.getBgAnsi(token)
      : typeof theme.bg === "function"
        ? theme.bg(token, "")
        : undefined;
    return parseAnsiRgb(ansi, "bg");
  } catch {
    return undefined;
  }
}

/** Combine OSC 10/11 terminal colors with Pi's active theme palette for the native popup. */
export function buildPanelAppearance(
  theme: ThemeLike | undefined,
  terminal: PanelAppearance | undefined,
): PanelAppearance | undefined {
  const background = terminal?.background;
  const surface = readBg(theme, "customMessageBg") ?? readBg(theme, "toolPendingBg") ?? readBg(theme, "userMessageBg") ?? terminal?.surface;
  const foreground = readFg(theme, "text") ?? terminal?.foreground;
  const muted = readFg(theme, "muted") ?? terminal?.muted;
  const border = readFg(theme, "borderMuted") ?? readFg(theme, "border") ?? terminal?.border;
  const accent = readFg(theme, "accent") ?? terminal?.accent;
  const error = readFg(theme, "error") ?? terminal?.error;

  const appearance: PanelAppearance = {};
  if (background) appearance.background = background;
  if (surface) appearance.surface = surface;
  if (foreground) appearance.foreground = foreground;
  if (muted) appearance.muted = muted;
  if (border) appearance.border = border;
  if (accent) appearance.accent = accent;
  if (error) appearance.error = error;
  return Object.keys(appearance).length > 0 ? appearance : undefined;
}
