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

/** Real keystrokes are never closer together than the component's duplicate-Enter guard. */
const KEY_GAP_MS = 200;

/** A key sent in the same instant as the previous one (e.g. a duplicate Enter from the terminal). */
const burst = (key: string) => ({ burst: key });
type Input = string | ReturnType<typeof burst>;

/**
 * Feeds keys one by one on a fake clock, spaced like real typing so the
 * duplicate-Enter guard does not swallow them. Rejects instead of hanging if the
 * questionnaire is not submitted or cancelled by the last key.
 */
async function run(keys: Input[], ctxOverrides: object = {}) {
  let now = 1_000_000;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    const ctx = {
      hasUI: true,
      mode: "tui",
      ui: {
        custom: async (factory: any) =>
          new Promise<AskResult>((resolve, reject) => {
            let finished = false;
            const c: AskComponent = factory(tui, theme, {}, (r: AskResult) => {
              finished = true;
              resolve(r);
            });
            for (const [i, input] of keys.entries()) {
              const key = typeof input === "string" ? input : input.burst;
              if (typeof input === "string") now += KEY_GAP_MS;
              c.render(80);
              c.handleInput(key);
              if (finished && i < keys.length - 1) return reject(new Error(`finished early at key ${i} of ${keys.length}`));
            }
            if (!finished) return reject(new Error(`questionnaire still open after ${keys.length} keys`));
            assert.ok(c.render(30).length > 0);
          }),
      },
      ...ctxOverrides,
    } as any;
    return await askUserTool.execute("id", params as any, undefined, undefined, ctx);
  } finally {
    Date.now = realNow;
  }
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

test("a duplicate Enter right after an auto-advance is ignored, not used to answer the next question", async () => {
  const keys: Input[] = [
    ENTER, // Q1 accepted -> Q2
    burst(ENTER), // duplicate in the same instant: dropped by the guard, Q2 stays unanswered
    "2", // Q2: toggle B (ignored if we had already jumped to Q3)
    ENTER, // Q2 answered -> Q3
    ENTER, ..."x".split(""), ENTER, // Q3: open Other editor, type, save -> review
    ENTER, // submit
  ];
  const res = await run(keys);
  assert.equal((res.content[0] as any).text, "User answers:\n1. DB: SQLite (recommended)\n2. Extras: B\n3. Name: Other: x");
});

test("self-shell renderCall and renderResult render a clean Q&A tree", () => {
  assert.equal(askUserTool.renderShell, "self");
  const callLines = askUserTool.renderCall!(params as any, theme, { isPartial: false, outputPad: 1 } as any).render(80);
  assert.match(callLines[0]!, /✓ Ask User \(\+3\)/);
  const resLines = askUserTool.renderResult!(
    {
      content: [{ type: "text", text: "ok" }],
      details: {
        questions: [
          { title: "Auth", question: "Auth method?", options: [{ label: "OAuth" }, { label: "API key" }], multiSelect: false, allowOther: true },
        ],
        answers: [{ selected: [0] }],
        cancelled: false,
      },
    } as any,
    { expanded: false, isPartial: false },
    theme,
    { outputPad: 1 } as any,
  ).render(80);
  assert.match(resLines.join("\n"), /└ Auth → OAuth/);
});
