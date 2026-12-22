import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { ansi256ToRgb, buildPanelAppearance, parseAnsiRgb } from "../src/panel-theme.ts";

const html = await readFile(new URL("../panel/popup.html", import.meta.url), "utf8");
const palette = html.slice(html.indexOf("const paletteKeys="), html.indexOf("const send="));
function harness() {
  const values = new Map<string, string>();
  const scope = { document: { documentElement: { style: {
    setProperty: (key: string, value: string) => values.set(key, value),
    removeProperty: (key: string) => values.delete(key),
  } } }, apply: undefined as unknown as (appearance: unknown) => void };
  runInNewContext(palette + "\nthis.apply=applyAppearance;", scope);
  return { values, apply: scope.apply };
}

test("popup adapts to terminal background without requiring accent or foreground", () => {
  const { values, apply } = harness();
  apply({ background: [15, 25, 35], foreground: [230, 240, 250] });
  assert.equal(values.get("color-scheme"), "dark");
  assert.equal(values.get("--text"), "rgb(230,240,250)");
  assert.ok(values.get("--panel-rgb"));
  apply({ background: [245, 240, 230] });
  assert.equal(values.get("color-scheme"), "light");
  assert.equal(values.get("--text"), "rgb(27,31,39)");
});

test("popup applies Pi theme surface, border, muted, accent, and error colors", () => {
  const { values, apply } = harness();
  apply({
    surface: [36, 40, 59],
    foreground: [192, 202, 245],
    muted: [160, 170, 204],
    border: [59, 66, 97],
    accent: [122, 162, 247],
    error: [247, 118, 142],
  });
  assert.equal(values.get("color-scheme"), "dark");
  assert.equal(values.get("--panel-rgb"), "36,40,59");
  assert.equal(values.get("--text"), "rgb(192,202,245)");
  assert.equal(values.get("--muted"), "rgb(160,170,204)");
  assert.equal(values.get("--border"), "rgb(59,66,97)");
  assert.equal(values.get("--accent"), "rgb(122,162,247)");
  assert.equal(values.get("--error"), "rgb(247,118,142)");
});

test("unreadable terminal foreground falls back and invalid appearance restores system colors", () => {
  const { values, apply } = harness();
  apply({ background: [0, 0, 0], foreground: [0, 0, 0], muted: [10, 10, 10], accent: [5, 5, 5], error: [10, 10, 10] });
  assert.equal(values.get("--text"), "rgb(245,247,251)");
  assert.notEqual(values.get("--muted"), "rgb(10,10,10)");
  assert.equal(values.get("--accent"), "rgb(245,247,251)");
  assert.equal(values.get("--error"), "rgb(255,172,184)");
  // Mid-gray surface where default pink/crimson error fallback lacks 4.5:1 contrast falls back to readable ink.
  apply({ surface: [150, 150, 150] });
  assert.equal(values.get("--error"), "rgb(0,0,0)");
  for (const invalid of [undefined, {}, { background: [NaN, 0, 0] }, { background: [300, 0, 0] }, { background: [0, 0] }, { surface: [-1, 0, 0] }]) {
    apply(invalid);
    assert.equal(values.size, 0);
  }
});

test("popup keeps header readable when terminal background opposes Pi surface polarity or on mid-gray surfaces", () => {
  const { values, apply } = harness();
  apply({ surface: [30, 33, 40], background: [255, 255, 255], foreground: [220, 223, 228] });
  assert.notEqual(values.get("--head-bg"), "rgb(255,255,255)");
  apply({ surface: [243, 245, 248], background: [10, 10, 12], foreground: [31, 35, 40] });
  assert.notEqual(values.get("--head-bg"), "rgb(10,10,12)");
  // Mid-gray surface where darkening the header would drop black text below 4.5:1 falls back to surface.
  apply({ surface: [128, 128, 128] });
  assert.equal(values.get("--text"), "rgb(0,0,0)");
  assert.equal(values.get("--head-bg"), "rgb(128,128,128)");
});

test("parseAnsiRgb decodes truecolor, 256-color, colon-separated, and basic 16-color SGR codes", () => {
  assert.deepEqual(parseAnsiRgb("\x1b[38;2;122;162;247m", "fg"), [122, 162, 247]);
  assert.deepEqual(parseAnsiRgb("\x1b[48;2;36;40;59m", "bg"), [36, 40, 59]);
  assert.deepEqual(parseAnsiRgb("\x1b[38:2::10:20:30m", "fg"), [10, 20, 30]);
  assert.deepEqual(parseAnsiRgb("\x1b[38;5;196m", "fg"), [255, 0, 0]);
  assert.deepEqual(parseAnsiRgb("\x1b[48;5;235m", "bg"), ansi256ToRgb(235));
  assert.deepEqual(parseAnsiRgb("\x1b[94m", "fg"), [59, 142, 234]);
  assert.deepEqual(parseAnsiRgb("\x1b[1;38;2;40;100;42;48;2;10;20;30m", "bg"), [10, 20, 30]);
  assert.equal(parseAnsiRgb("\x1b[38;2;40;100;42m", "bg"), undefined);
  assert.equal(parseAnsiRgb("\x1b[48;2;30;90;35m", "fg"), undefined);
  assert.equal(parseAnsiRgb("\x1b[38;5;42m", "bg"), undefined);
  assert.equal(parseAnsiRgb("\x1b[38;5;m", "fg"), undefined);
  assert.equal(parseAnsiRgb("\x1b[38;2;10;20;m", "fg"), undefined);
  assert.equal(parseAnsiRgb("", "fg"), undefined);
});

test("buildPanelAppearance merges Pi theme colors with OSC terminal colors", () => {
  const theme = {
    getBgAnsi: (token: string) => token === "customMessageBg" ? "\x1b[48;2;36;40;59m" : "",
    getFgAnsi: (token: string) => ({
      text: "\x1b[38;2;192;202;245m",
      muted: "\x1b[38;2;120;124;153m",
      borderMuted: "\x1b[38;2;59;66;97m",
      accent: "\x1b[38;2;122;162;247m",
      error: "\x1b[38;2;247;118;142m",
    }[token] ?? ""),
  };
  assert.deepEqual(buildPanelAppearance(theme, { background: [26, 27, 38], foreground: [255, 255, 255] }), {
    background: [26, 27, 38],
    surface: [36, 40, 59],
    foreground: [192, 202, 245],
    muted: [120, 124, 153],
    border: [59, 66, 97],
    accent: [122, 162, 247],
    error: [247, 118, 142],
  });
  assert.equal(buildPanelAppearance(undefined, undefined), undefined);
});
