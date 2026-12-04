import test from "node:test";
import assert from "node:assert/strict";
import { advance, canSubmit, choose, formatAnswers, initialState, moveCursor, moveTab, normalize, setOther, toggle } from "../src/state.ts";

const qs = normalize([
  { title: "DB", question: "Which DB?", options: [{ label: "Postgres" }, { label: "SQLite" }], recommended: "sqlite" },
  { title: "Extras", question: "Extras?", options: [{ label: "A" }, { label: "B" }, { label: "C" }], multiSelect: true },
  { title: "Name", question: "Project name?" },
]);

test("normalize matches recommended case-insensitively and forces Other for free-text questions", () => {
  assert.equal(qs[0].recommended, 1);
  assert.equal(qs[1].recommended, -1);
  assert.equal(qs[2].allowOther, true);
  assert.equal(normalize([{ title: "", question: "x", options: [{ label: "a" }], allowOther: false }])[0].title, "Q1");
});

test("recommended option is preselected with the cursor on it", () => {
  const s = initialState(qs);
  assert.deepEqual(s.answers[0].selected, [1]);
  assert.equal(s.cursor[0], 1);
  assert.equal(canSubmit(s), false);
});

test("tabs and cursor wrap, including the review tab and Other row", () => {
  let s = initialState(qs);
  s = moveTab(s, -1);
  assert.equal(s.tab, 3);
  s = moveTab(s, 1);
  assert.equal(s.tab, 0);
  s = moveCursor(s, 1); // Other row
  assert.equal(s.cursor[0], 2);
  s = moveCursor(s, 1);
  assert.equal(s.cursor[0], 0);
});

test("multi-select toggles, Other text, advance to unanswered, and formatting", () => {
  let s = initialState(qs);
  s = advance(choose(s));
  assert.equal(s.tab, 1);
  s = toggle(s);
  s = toggle(moveCursor(moveCursor(s, 1), 1));
  s = setOther(s, " D ");
  assert.deepEqual(s.answers[1], { selected: [0, 2], other: "D" });
  s = advance(s);
  assert.equal(s.tab, 2);
  s = advance(setOther(s, "demo"));
  assert.equal(s.tab, 3);
  assert.ok(canSubmit(s));
  assert.equal(
    formatAnswers(qs, s.answers),
    "User answers:\n1. DB: SQLite (recommended)\n2. Extras: A; C; Other: D\n3. Name: Other: demo"
  );
});

test("single-select Other replaces the chosen option", () => {
  const s = setOther(initialState(qs), "MySQL");
  assert.deepEqual(s.answers[0], { selected: [], other: "MySQL" });
});

test("advance goes to the next question even when it is preselected", () => {
  const two = normalize([
    { title: "A", question: "A?", options: [{ label: "x" }, { label: "y" }], recommended: "x" },
    { title: "B", question: "B?", options: [{ label: "x" }, { label: "y" }], recommended: "y" },
  ]);
  let s = advance(choose(initialState(two)));
  assert.equal(s.tab, 1);
  s = advance(s);
  assert.equal(s.tab, 2);
  assert.equal(advance(s).tab, 2);
});
