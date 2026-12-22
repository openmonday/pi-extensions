# pi-team

A [pi](https://pi.dev) extension that lets the agent delegate tasks to in-process child agents and run multi-agent collaboration teams (coding + review, auditing, debugging, and design debates).
Each agent runs in a separate pi session (same process, no subprocess) with your coding tools, skills, and extensions.

## Install

From the repository root:

```bash
pi install ./pi-team
```

Or load it directly for development:

```bash
pi -e ./pi-team/src/index.ts
```

## Tools

### `agent`

Runs a task in an independent child agent.

| Parameter           | Description                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------- |
| `prompt`            | The complete task.                                                                          |
| `description`       | Short label shown in the UI.                                                                |
| `mode`              | Optional. Preset name queried over `pi.events` (`modes:list`), if a mode provider is loaded. |
| `model`             | Optional. `provider/modelId` or a fuzzy name such as `haiku`. Overrides mode/current model. |
| `thinking`          | Optional. `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`.                     |
| `tools`             | Optional. Explicit tool allowlist for the agent.                                            |
| `inherit_context`   | Optional. Fork the current conversation into the agent instead of starting fresh.           |
| `run_in_background` | Optional. Return an id immediately instead of waiting.                                      |
| `resume`            | Optional. Id of a finished agent to continue with `prompt`, keeping its context.            |

### `get_agent`

Returns an agent's status and result once finished.
By default it returns immediately; with `wait: true` it blocks until the agent finishes or `timeout_seconds` (default 300) runs out.

### `steer_agent`

Sends a message to a running agent, which reads it after its current tool call.

### `team`

Launches 2 or more named agents (often different models, roles, or modes) in a shared collaboration team where they work autonomously and iterate via their injected `post_team` tool until they reach consensus, escalate a blocking decision to the lead, or hit `max_rounds`.
Works for hands-on coding + review loops, auditing, debugging, and design debates.
Only the agreed outcome and a compact team log are returned so the main agent's context stays clean.

| Parameter           | Description                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------- |
| `description`       | Short task or topic title shown in the UI.                                                  |
| `prompt`            | Distilled task brief: goal, constraints, relevant file paths, and acceptance criteria.      |
| `participants`      | At least 2 entries: `{ name, role, mode?, model?, thinking?, tools?, inherit_context? }`.   |
| `max_rounds`        | Optional. Maximum total posts across participants (default 6, max 20).                      |
| `run_in_background` | Optional. Return the team id immediately; a notification arrives on completion.             |

### `get_team`

Checks an agent team's progress, waits for it (`wait: true`), or reads a specific post verbatim (`message_seq`).

### `steer_team`

Sends guidance into a running agent team (broadcast or addressed to a single participant), or reopens a concluded team with extra rounds while preserving every participant's context.

## Commands and Live Interaction

- **`/team <task>`**: Asks the main agent to distill the task and launch a `team`. Calling `/team` with no arguments opens the live teams overlay.
- **`/teams [id]`**: Opens a live scrollable overlay showing the Markdown team board, per-member tool traces (`Tab`), team switching (`[`/`]`), and inline messaging (`m`).
- **`@member <message>` / `@team <message>`**: While an agent team is running, type directly in the prompt to steer a participant or broadcast to the team without interrupting the main agent (with `@` autocomplete).

Pressing Esc to interrupt the parent stops all running agents and teams.
If only background work is running, press Esc at the empty editor to stop it.

Child agents cannot spawn further agents or teams.

## Development

```bash
npm run check   # typecheck
npm test        # vitest
npm run lint    # biome + markdown lint
```
