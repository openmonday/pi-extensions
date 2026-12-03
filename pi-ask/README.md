# pi-ask

An interactive question tool for the [pi coding agent](https://pi.dev), in the style of Claude Code's AskUserQuestion.

Adds one LLM-callable tool, `ask_user`. The agent asks several questions in one call and the user answers them in a single TUI form.

## Install

From the repository root:

```bash
pi install ./pi-ask
```

## What it adds

**`ask_user`** takes `questions`, an array where each question has these fields:

| Field | Meaning |
| --- | --- |
| `title` | Short tab label, e.g. `Auth` |
| `question` | Full question text |
| `options` | `[{ label, description? }]`; omit for a free-text question |
| `recommended` | Label of the recommended option; it is preselected |
| `multiSelect` | Allow several options (default `false`) |
| `allowOther` | Offer a typed "Other" answer (default `true`) |

The form shows one tab per question plus a final **Submit** tab that reviews every answer.

| Key | Action |
| --- | --- |
| `↑` `↓` | Move between options |
| `1`–`9` | Pick an option (toggle it in multi-select) |
| `Space` | Select / toggle the option under the cursor |
| `Enter` | Confirm and go to the next unanswered question. On a question that already has the recommendation preselected, Enter accepts it. |
| `Tab` / `Shift+Tab`, `←` `→` | Move between questions and the review tab |
| `Esc` | Leave the "Other" editor, or dismiss the form |

The agent receives one line per question, e.g. `1. DB: SQLite (recommended)`.

Without the interactive TUI (print, JSON, or RPC mode), the tool returns an error. The error tells the agent to ask the questions in plain text instead.

## Test

```bash
npm test
npm run typecheck
```

## License

MIT; see [LICENSE](LICENSE).
