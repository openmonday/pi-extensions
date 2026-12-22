# pi-subagents

A [pi](https://pi.dev) extension that lets the agent delegate tasks to in-process subagents.
Each subagent is a separate pi session (same process, no subprocess) with the default coding tools, your skills, and your extensions.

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

| Parameter           | Description                                                                          |
| ------------------- | ------------------------------------------------------------------------------------ |
| `prompt`            | The complete task.                                                                   |
| `description`       | Short label shown in the UI.                                                         |
| `model`             | Optional. `provider/modelId` or a fuzzy name such as `haiku`. Defaults to the current model. |
| `thinking`          | Optional. `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`.              |
| `inherit_context`   | Optional. Fork the current conversation into the subagent instead of starting fresh. |
| `run_in_background` | Optional. Return an id immediately instead of waiting.                               |
| `resume`            | Optional. Id of a finished subagent to continue with `prompt`, keeping its context.  |

The agent chooses the mode for each call:

- **Foreground** (default): the call waits for the subagent and returns its final answer.
  The tool result shows live progress, and pressing Esc aborts the subagent along with the turn.
  If you send a steering message (Enter) while the parent is waiting, the subagent automatically moves to the background without losing progress so the parent can reply right away; `Alt+Enter` follow-ups stay queued until it finishes.
- **Background**: the call returns the id immediately, so the agent can keep working and you can keep talking to it.
  The widget above the editor shows each subagent's progress and final status until its result is delivered.
  Results arrive together at the end of the current turn, after tool results, or as a follow-up if the parent is idle.
  Results already fetched with `get_subagent_result` are not sent again.

Pressing Esc to interrupt the parent also stops its running subagents.
If only background subagents are running, press Esc at the empty editor to stop them.
Stopped tasks do not restart the parent, and completed results remain available.

Subagents cannot spawn further subagents.

### `get_subagent_result`

Returns a subagent's status, and its result once it has finished.
By default it returns immediately.
With `wait: true` it blocks until the subagent finishes or `timeout_seconds` (default 300) runs out.

### `steer_subagent`

Sends a message to a running subagent, which reads it after its current tool call.

## Lifetime

Subagents belong to the current pi session.
Switching or closing the session aborts and disposes all of them.
Subagent sessions are kept in memory only.

## Development

```bash
npm run check   # typecheck
npm test        # vitest
npm run lint    # biome + markdown lint
```
