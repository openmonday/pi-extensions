// Pure questionnaire state: no TUI imports, so it can be unit-tested.

export interface OptionInput {
  label: string;
  description?: string;
}

export interface QuestionInput {
  title: string;
  question: string;
  options?: OptionInput[];
  recommended?: string;
  multiSelect?: boolean;
  allowOther?: boolean;
}

export interface Question {
  title: string;
  question: string;
  options: OptionInput[];
  /** Index into options, or -1. */
  recommended: number;
  multiSelect: boolean;
  allowOther: boolean;
}

export interface Answer {
  /** Chosen option indexes (in option order). */
  selected: number[];
  /** Free text typed under "Other", if any. */
  other?: string;
}

export interface State {
  questions: Question[];
  answers: Answer[];
  /** 0..questions.length; questions.length is the review/submit tab. */
  tab: number;
  /** Cursor row per question; row === options.length is the "Other" row. */
  cursor: number[];
}

export function normalize(inputs: QuestionInput[]): Question[] {
  return inputs.map((q, i) => {
    const options = q.options ?? [];
    const rec = q.recommended?.trim().toLowerCase();
    const recommended = rec ? options.findIndex((o) => o.label.trim().toLowerCase() === rec) : -1;
    return {
      title: q.title?.trim() || `Q${i + 1}`,
      question: q.question,
      options,
      recommended,
      multiSelect: q.multiSelect === true,
      // A question without options is free-text only, so "Other" is forced on.
      allowOther: options.length === 0 || q.allowOther !== false,
    };
  });
}

export function initialState(questions: Question[]): State {
  return {
    questions,
    // The recommended option is preselected, so Enter accepts it.
    answers: questions.map((q) => ({ selected: q.recommended >= 0 ? [q.recommended] : [] })),
    tab: 0,
    cursor: questions.map((q) => Math.max(0, q.recommended)),
  };
}

export function rowCount(q: Question): number {
  return q.options.length + (q.allowOther ? 1 : 0);
}

export function isOtherRow(q: Question, row: number): boolean {
  return q.allowOther && row === q.options.length;
}

export function isAnswered(a: Answer): boolean {
  return a.selected.length > 0 || Boolean(a.other);
}

export function canSubmit(s: State): boolean {
  return s.answers.every(isAnswered);
}

export function moveTab(s: State, delta: number): State {
  const total = s.questions.length + 1;
  return { ...s, tab: (s.tab + delta + total) % total };
}

export function moveCursor(s: State, delta: number): State {
  const q = s.questions[s.tab];
  if (!q) return s;
  const rows = rowCount(q);
  const cursor = [...s.cursor];
  cursor[s.tab] = (cursor[s.tab] + delta + rows) % rows;
  return { ...s, cursor };
}

export function setCursor(s: State, row: number): State {
  const q = s.questions[s.tab];
  if (!q || row < 0 || row >= rowCount(q)) return s;
  const cursor = [...s.cursor];
  cursor[s.tab] = row;
  return { ...s, cursor };
}

function withAnswer(s: State, answer: Answer): State {
  const answers = [...s.answers];
  answers[s.tab] = answer;
  return { ...s, answers };
}

/** Space / number key in multi-select: toggle the option under the cursor. */
export function toggle(s: State): State {
  const q = s.questions[s.tab];
  if (!q) return s;
  const row = s.cursor[s.tab];
  if (row >= q.options.length) return s;
  const a = s.answers[s.tab];
  const selected = a.selected.includes(row) ? a.selected.filter((i) => i !== row) : [...a.selected, row].sort((x, y) => x - y);
  return withAnswer(s, { ...a, selected });
}

/** Single-select: choose the option under the cursor (clears free text). */
export function choose(s: State): State {
  const q = s.questions[s.tab];
  if (!q) return s;
  const row = s.cursor[s.tab];
  if (row >= q.options.length) return s;
  return withAnswer(s, { selected: [row] });
}

/** Save "Other" text. Single-select replaces the choice; multi-select adds to it. */
export function setOther(s: State, text: string): State {
  const q = s.questions[s.tab];
  if (!q) return s;
  const other = text.trim() || undefined;
  const a = s.answers[s.tab];
  return withAnswer(s, q.multiSelect ? { ...a, other } : { selected: other ? [] : a.selected, other });
}

/** Advance after answering: next unanswered question, else the review tab. */
export function advance(s: State): State {
  for (let i = s.tab + 1; i < s.questions.length; i++) {
    if (!isAnswered(s.answers[i])) return { ...s, tab: i };
  }
  for (let i = 0; i < s.tab; i++) {
    if (!isAnswered(s.answers[i])) return { ...s, tab: i };
  }
  return { ...s, tab: s.questions.length };
}

export function answerLabels(q: Question, a: Answer): string[] {
  const labels = a.selected.map((i) => q.options[i]?.label ?? "");
  if (a.other) labels.push(`Other: ${a.other}`);
  return labels;
}

/** Text returned to the model. */
export function formatAnswers(questions: Question[], answers: Answer[]): string {
  const lines = questions.map((q, i) => {
    const a = answers[i];
    const labels = answerLabels(q, a);
    const note = q.recommended >= 0 && a.selected.length === 1 && a.selected[0] === q.recommended && !a.other ? " (recommended)" : "";
    return `${i + 1}. ${q.title}: ${labels.length ? labels.join("; ") : "(no answer)"}${note}`;
  });
  return `User answers:\n${lines.join("\n")}`;
}
