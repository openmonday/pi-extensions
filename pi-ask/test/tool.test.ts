import test from "node:test";
import assert from "node:assert/strict";
import { AskComponent, type AskResult } from "../src/component.ts";
import { askUserTool, NO_UI_MESSAGE } from "../src/index.ts";
import type { AskDetails } from "../src/index.ts";

const theme = { fg: (_c: string, s: string) => s, bg: (_c: string, s: string) => s, bold: (s: string) => s } as any;
const tui = { requestRender() {}, terminal: { rows: 40, columns: 80 } } as any;
const ENTER = "\r", TAB = "\t", ESC = "\x1b", RIGHT = "\x1b[C", DOWN = "\x1b[B", SPACE = " ";

const params = {
  questions: [
    { title: "DB", question: "Which DB?", options: [{ label: "Postgres", description: "server" }, { label: "SQLite" }], recommended: "SQLite" },
    { title: "Extras", question: "Extras?", options: [{ label: "A" }, { label: "B" }], multiSelect: true },
    { title: "Name", question: "Project name?" },
  ],
};

function run(keys: string[], ctxOverrides: object = {}) {
  const ctx = {
    hasUI: true,
    mode: "tui",
    ui: {
      custom: async (factory: any) =>
        new Promise<AskResult>((resolve) => {
          const c: AskComponent = factory(tui, theme, {}, resolve);
          for (const k of keys) {
            c.render(80);
            c.handleInput(k);
          }
          assert.ok(c.render(30).length > 0);
        }),
    },
    ...ctxOverrides,
  } as any;
  return askUserTool.execute("id", params as any, undefined, undefined, ctx);
}

test("without UI it returns an error telling the agent to ask in plain text", async () => {
  const res = await askUserTool.execute("id", params as any, undefined, undefined, { hasUI: false, mode: "print" } as any);
  assert.equal((res as any).isError, true);
  assert.equal((res.content[0] as any).text, NO_UI_MESSAGE);
});

test("Enter accepts the recommendation; number, space and typed Other answers flow to review", async () => {
  const keys = [
    ENTER, // Q1: accept recommended SQLite -> Q2
    "2", SPACE, // toggle B, then toggle B again (cursor on B) -> none
    "1", // toggle A
    ENTER, // next -> Q3
    ENTER, ..."my-app".split(""), ENTER, // type free text -> review
    ENTER, // submit
  ];
  const res = await run(keys);
  assert.equal((res.content[0] as any).text, "User answers:\n1. DB: SQLite (recommended)\n2. Extras: A\n3. Name: Other: my-app");
  assert.equal((res.details as AskDetails).cancelled, false);
});

test("review blocks submit until every question is answered; Esc cancels", async () => {
  const res = await run([TAB, TAB, TAB, ENTER, RIGHT, DOWN, ESC]);
  assert.equal((res.details as AskDetails).cancelled, true);
  assert.match((res.content[0] as any).text, /dismissed/);
});
