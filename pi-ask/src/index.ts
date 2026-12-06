import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { AskComponent, type AskResult } from "./component.ts";
import { answerLabels, formatAnswers, normalize, type Answer, type Question } from "./state.ts";

const OptionSchema = Type.Object({
  label: Type.String({ description: "Short answer text." }),
  description: Type.Optional(Type.String({ description: "What choosing it implies." })),
});

const QuestionSchema = Type.Object({
  title: Type.String({ description: "Short tab label, e.g. 'Auth'." }),
  question: Type.String({ description: "Full question text." }),
  options: Type.Optional(Type.Array(OptionSchema, { description: "Choices. Omit for a free-text question." })),
  recommended: Type.Optional(Type.String({ description: "Label of your recommended option; it is preselected." })),
  multiSelect: Type.Optional(Type.Boolean({ description: "Allow several options (default false)." })),
  allowOther: Type.Optional(Type.Boolean({ description: "Offer a free-text 'Other' answer (default true)." })),
});

const Params = Type.Object({
  questions: Type.Array(QuestionSchema, { description: "Questions to ask together, in order." }),
});

export interface AskDetails {
  questions: Question[];
  answers: Answer[];
  cancelled: boolean;
}

export const NO_UI_MESSAGE =
  "Error: ask_user needs the interactive terminal UI, which is not available. Ask these questions in plain text in your reply instead, with your recommended answer for each, and wait for the user.";

function result(text: string, details: AskDetails, isError = false) {
  return { content: [{ type: "text" as const, text }], details, ...(isError ? { isError: true } : {}) };
}

export const askUserTool: ToolDefinition<typeof Params, AskDetails> = {
  name: "ask_user",
  label: "Ask User",
  description:
    "Ask the user one or more questions in an interactive form and wait for the answers. Use it only for decisions the user must make, not for facts you can look up. Batch every question you can ask now into one call. Give each question options and a recommended option where you can; the user can also type their own answer.",
  promptSnippet: "Ask the user batched multiple-choice questions with a recommended answer preselected.",
  parameters: Params,
  executionMode: "sequential",

  async execute(_toolCallId: string, params: Static<typeof Params>, _signal, _onUpdate, ctx) {
    const questions = normalize(params.questions);
    if (!ctx.hasUI || ctx.mode !== "tui") {
      return result(NO_UI_MESSAGE, { questions, answers: [], cancelled: true }, true);
    }
    if (questions.length === 0) {
      return result("Error: no questions provided.", { questions, answers: [], cancelled: true }, true);
    }

    const outcome = await ctx.ui.custom<AskResult>((tui, theme, _kb, done) => new AskComponent(tui, theme, questions, done));
    if (!outcome || outcome.cancelled) {
      return result("The user dismissed the questions without answering. Ask how they want to proceed.", {
        questions,
        answers: [],
        cancelled: true,
      });
    }
    const answers = outcome.state.answers;
    return result(formatAnswers(questions, answers), { questions, answers, cancelled: false });
  },

  // Claude Code style; pi-ui replaces these with its own Q&A tree when loaded.
  renderCall(args, theme) {
    const qs = Array.isArray(args.questions) ? args.questions : [];
    const titles = qs.map((q) => q.title).filter(Boolean).join(", ");
    const label = titles || `${qs.length} question${qs.length === 1 ? "" : "s"}`;
    return new Text(theme.bold("Ask User") + theme.fg("muted", `(${label})`), 0, 0);
  },

  renderResult(res, _options, theme) {
    const gutter = theme.fg("dim", "  ⎿  ");
    const d = res.details;
    const first = res.content[0];
    if (!d || d.answers.length === 0) {
      const msg = d?.cancelled && !res.isError ? "Declined" : first?.type === "text" ? first.text : "Cancelled";
      return new Text(gutter + theme.fg(res.isError ? "error" : "warning", msg), 0, 0);
    }
    const rows = d.questions.map((q, i) => {
      const labels = answerLabels(q, d.answers[i]);
      const answer = labels.length ? theme.fg("text", labels.join(", ")) : theme.fg("dim", "(no answer)");
      return `${i === 0 ? gutter : "     "}${theme.fg("dim", "·")} ${theme.fg("muted", q.question)} ${theme.fg("dim", "→")} ${answer}`;
    });
    return new Text(rows.join("\n"), 0, 0);
  },
};

export default function ask(pi: ExtensionAPI): void {
  pi.registerTool(askUserTool);
}
