# pi-commands

Turn your own shell commands and scripts into `/` commands in [pi](https://github.com/earendil-works/pi).

pi already has `!cmd` (run bash, send the output to the agent), `!!cmd` (run bash, keep it out of context), prompt templates (`/name` that expands to a prompt), and skills. pi-commands adds **named, reusable shell commands with arguments** that show their output, send it to the agent, or insert it into the editor.

## Configure

Two sources, both optional. Later ones override earlier ones by name:

1. `~/.pi/agent/extensions/pi-commands/commands.json` (global)
2. `~/.pi/agent/extensions/pi-commands/commands/*` (global executable scripts)
3. `<project>/.pi/commands.json` (project)
4. `<project>/.pi/commands/*` (project executable scripts)

### commands.json

```json
{
  "timeout": 60,
  "commands": {
    "gs": "git status --short",
    "log": { "command": "git log --oneline -n ${1:-10}", "description": "Recent commits" },
    "test": { "command": "npm test --", "mode": "send", "timeout": 600, "description": "Run tests and give the result to the agent" },
    "branch": { "command": "git branch --show-current", "mode": "insert" }
  }
}
```

| Field | Default | Meaning |
|---|---|---|
| `command` | required | Shell string, run with `bash -c` in the project directory |
| `description` | the command | Shown in the `/` menu |
| `mode` | `"show"` | `show`, `send` or `insert` (see below) |
| `timeout` | `60` | Seconds; `0` = no timeout. You can also set top-level `timeout` and `mode` defaults |

A command can be a plain string as shorthand for `{ "command": "..." }`.

### Script directory

Any **executable** file in `commands/` becomes a command. The name is the filename without its extension (`deploy.sh` → `/deploy`). The leading comment block holds the metadata:

```bash
#!/usr/bin/env bash
# Deploy to an environment
# mode: send
# timeout: 300
set -euo pipefail
./scripts/deploy.sh "${1:-staging}"
```

The first comment line is the description. `mode:` and `timeout:` lines are optional. `#`, `//`, `--` and `;` comments work, so the script can be written in any language. Run `chmod +x` on the file, because pi-commands skips scripts that aren't executable and shows a warning.

## Arguments

`/log 5` and `/test src/foo.test.ts --watch` split the text after the command name into words, the way a shell does. Quotes and backslashes group words; pi-commands doesn't expand `$`, globs or `$(...)`.

The arguments are passed as positional parameters (`$1`, `$@`) and are never pasted into the shell string, so `/gs '$(rm -rf ~)'` is harmless. If your command doesn't refer to `$1`…`$9`, `$@`, `$*` or `$#`, pi-commands appends `"$@"`, which makes `"gs": "git status"` behave like `git status "$@"`.

## Modes

- **show**: displays the output in the transcript as a collapsible block. The agent doesn't see it.
- **send**: adds the output to the conversation and starts a turn. If the agent is busy, the output waits until the agent finishes.
- **insert**: puts the output in the editor, after any text that's already there, so you can edit it before sending.

While a command runs in the TUI, pi shows a loader. Press **Esc** to cancel the command. A command that times out or is cancelled is killed. pi sends SIGTERM first and SIGKILL after 5 seconds. Output is capped at the last 2000 lines or 50 KB.

## Reloading

The config is read when the extension loads and again on every session start. That includes `/reload`, `/new`, `/resume` and forks. After you edit the config, run `/reload`. If you delete a command, it stays in the menu until you reload and only prints a hint if you run it.

## Notes

- **Trust:** Project commands only run in projects you trust (`/trust`), the same rule pi applies to project `.pi` resources.
- **Name clashes:** Don't reuse the name of a built-in command such as `/model` or `/reload`. If it matches another extension's command, pi adds a numeric suffix to both, like `/review:1`.
- **Shell:** JSON commands run under `bash`.
