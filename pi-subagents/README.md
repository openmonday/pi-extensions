# pi-subagents

A [pi](https://pi.dev) extension that lets the agent delegate tasks to in-process subagents and run multi-model discussion rooms.
Each subagent is a separate pi session (same process, no subprocess) with your coding tools, skills, and extensions.

## Install

From the repository root:

```bash
pi install ./pi-subagents
```

Or load it directly for development:

```bash
pi -e ./pi-subagents/src/index.ts
```

## Tools

### `subagent`

Runs a task in a subagent.

| Parameter           | Description                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------- |
| `prompt`            | The complete task.                                                                          |
| `description`       | Short label shown in the UI.                                                                |
| `mode`              | Optional. Preset name queried over `pi.events` (`modes:list`), if a mode provider is loaded. |
| `model`             | Optional. `provider/modelId` or a fuzzy name such as `haiku`. Overrides mode/current model. |
| `thinking`          | Optional. `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`.                     |
| `tools`             | Optional. Explicit tool allowlist for the subagent.                                         |
| `inherit_context`   | Optional. Fork the current conversation into the subagent instead of starting fresh.        |
| `run_in_background` | Optional. Return an id immediately instead of waiting.                                      |
| `resume`            | Optional. Id of a finished subagent to continue with `prompt`, keeping its context.         |

### `get_subagent_result`

Returns a subagent's status and result once finished.
By default it returns immediately; with `wait: true` it blocks until the subagent finishes or `timeout_seconds` (default 300) runs out.

### `steer_subagent`

Sends a message to a running subagent, which reads it after its current tool call.

### `discuss`

Launches 2 or more named subagents (often different models or modes) in a shared discussion room where they iterate autonomously via their injected `post_room` tool until they reach consensus, escalate a blocking decision to the lead, or hit `max_rounds`.
Only the agreed solution and a compact discussion log are returned so the main agent's context stays clean.

| Parameter           | Description                                                                        |
| ------------------- | ---------------------------------------------------------------------------------- |
| `description`       | Short topic title shown in the UI.                                                 |
| `prompt`            | Distilled problem brief: goal, constraints, relevant file paths, acceptance criteria. |
| `participants`      | At least 2 entries: `{ name, role, mode?, model?, thinking?, tools?, inherit_context? }`. |
| `max_rounds`        | Optional. Maximum total posts across participants (default 6, max 20).             |
| `run_in_background` | Optional. Return the room id immediately; a notification arrives on completion.    |

### `get_room`

Checks a discussion room's progress, waits for it (`wait: true`), or reads a specific post verbatim (`message_seq`).

### `steer_room`

Sends guidance into a running discussion room (broadcast or addressed to a single participant), or reopens a concluded room with extra rounds while preserving every participant's context.

## Commands and Live Interaction

- **`/discuss <problem>`**: Asks the main agent to distill the problem and launch a `discuss` room.
- **`/room [id]`**: Opens a live scrollable overlay showing the Markdown discussion, per-member tool traces (`Tab`), room switching (`[`/`]`), and inline messaging (`m`).
- **`@member <message>` / `@room <message>`**: While a discussion room is running, type directly in the prompt to steer a participant or broadcast to the room without interrupting the main agent (with `@` autocomplete).

Pressing Esc to interrupt the parent stops all running subagents and rooms.
If only background work is running, press Esc at the empty editor to stop it.

Subagents cannot spawn further subagents or rooms.

## Development

```bash
npm run check   # typecheck
npm test        # vitest
npm run lint    # biome + markdown lint
```
