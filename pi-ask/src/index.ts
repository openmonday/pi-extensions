import type { ExtensionAPI, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { AskComponent, type AskResult } from "./component.ts";
import { answerLabels, formatAnswers, normalize, type Answer, type Question } from "./state.ts";

function viewportWidth(width: number): number {
  return Math.max(1, Math.min(width, Math.max(Math.floor(width * 0.88), width - 12)));
}

function oneLine(value: string, max: number): string {
  const clean = value.replace(/\s+/g, " ").trim();
  return visibleWidth(clean) <= max ? clean : truncateToWidth(clean, Math.max(1, max), "…");
}

function safeTheme(theme: Theme | undefined): Theme {
  if (theme) return theme;
  const id = (_c: string, text: string) => text;
  return { fg: id, bg: id, bold: (t: string) => t } as unknown as Theme;
}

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
  renderShell: "self",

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

  renderCall(args, rawTheme, context): Component {
    const theme = safeTheme(rawTheme);
    const qs = Array.isArray(args.questions) ? args.questions : [];
    const pad = " ".repeat(Math.max(0, context?.outputPad ?? 1));
    const isPending = context?.isPartial ?? false;
    const icon = isPending
      ? theme.fg("accent", "●")
      : context?.isError
        ? theme.fg("error", "✗")
        : theme.fg("success", "✓");
    const count = qs.length > 0 ? theme.fg("dim", ` (+${qs.length})`) : "";
    return {
      invalidate() {},
      render(width: number): string[] {
        const usable = viewportWidth(Math.max(1, width));
        return [truncateToWidth(`${pad}${icon} ${theme.bold(theme.fg("toolTitle", "Ask User"))}${count}`, usable, "…")];
      },
    };
  },

  renderResult(res, options, rawTheme, context): Component {
    const theme = safeTheme(rawTheme);
    const pad = " ".repeat(Math.max(0, context?.outputPad ?? 1));
    const d = res.details;
    const first = res.content[0];

    return {
      invalidate() {},
      render(width: number): string[] {
        const usable = viewportWidth(Math.max(1, width));
        if (options.isPartial) {
          return [truncateToWidth(`${pad}${theme.fg("dim", "└")} ${theme.fg("muted", "Waiting for answers…")}`, usable, "…")];
        }
        if (!d || !Array.isArray(d.answers) || !Array.isArray(d.questions) || d.answers.length === 0) {
          const msg = d?.cancelled && !res.isError ? "Declined" : first?.type === "text" ? first.text : "Cancelled";
          const color = res.isError ? "error" : "dim";
          return [truncateToWidth(`${pad}${theme.fg("dim", "└")} ${theme.fg(color, oneLine(msg, usable))}`, usable, "…")];
        }
        const rows: string[] = [];
        for (let i = 0; i < d.questions.length; i++) {
          const q = d.questions[i]!;
          const labels = answerLabels(q, d.answers[i]);
          const isLast = i === d.questions.length - 1;
          const branch = isLast ? "└ " : "├ ";
          const cont = isLast ? "  " : "│ ";
          const answerText = labels.length ? labels.join(", ") : "(no answer)";
          if (options.expanded) {
            const innerWidth = Math.max(1, usable - visibleWidth(pad) - 2);
            const qWrapped = wrapTextWithAnsi(theme.fg("muted", q.question || q.title), innerWidth);
            for (let j = 0; j < qWrapped.length; j++) {
              rows.push(truncateToWidth(`${pad}${theme.fg("dim", j === 0 ? branch : cont)}${qWrapped[j]!}`, usable, ""));
            }
            const ansWidth = Math.max(1, usable - visibleWidth(pad) - 4);
            const aWrapped = wrapTextWithAnsi(theme.fg("text", answerText), ansWidth);
            for (let j = 0; j < aWrapped.length; j++) {
              const lead = j === 0 ? `${theme.fg("dim", "→ ")}` : "  ";
              rows.push(truncateToWidth(`${pad}${theme.fg("dim", cont)}${lead}${aWrapped[j]!}`, usable, ""));
            }
          } else {
            const labelText = q.title || q.question;
            const qText = oneLine(labelText, Math.min(52, Math.max(12, Math.floor(usable * 0.45))));
            const aText = oneLine(answerText, Math.max(12, usable - visibleWidth(pad) - visibleWidth(qText) - 8));
            rows.push(
              truncateToWidth(
                `${pad}${theme.fg("dim", branch)}${theme.fg("muted", qText)}${theme.fg("dim", " → ")}${theme.fg("text", aText)}`,
                usable,
                "…",
              ),
            );
          }
        }
        return rows;
      },
    };
  },
};

export default function ask(pi: ExtensionAPI): void {
  pi.registerTool(askUserTool);
}
