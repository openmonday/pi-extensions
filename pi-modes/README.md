# pi-modes

Use `/mode` to open the picker, `/mode web` to choose directly, or Ctrl+Shift+M to cycle where supported. The footer shows `◇` before the first run and `◆` once locked. Use `/new` to start over. Sessions with existing user messages and no saved mode keep their native behavior.

| Mode | System prompt | Tools |
| --- | --- | --- |
| minimal (default) | Empty | None |
| web | Empty | web_search, fetch_content, get_search_content |
| plan | prompts/plan.md | web plus read, grep, find, ls |
| code | Native | Original active tools |

## Configuration

Pi copies missing defaults into `~/.pi/agent/extensions/pi-modes/` on startup. Edit `modes.json` and `prompts/plan.md` there, then use `/reload`. The session stores the mode name and lock, not a snapshot of its definition. Editing a definition affects resumed sessions too.

Set `default` to a mode name. Each mode accepts `description`, `extends`, `tools`, and either `prompt` or `promptFile` (relative to the configuration directory). Tool arrays add to inherited lists without duplicates. A prompt replaces the inherited text. Use `"native"` for Pi's original prompt or tool selection. Missing tools are skipped with a warning; install pi-web-search for the web tools.

Load after tool-registering extensions. The allowlist governs model tools, not user commands, other extensions, or provider-side instructions. It is not an operating-system sandbox. Invalid configuration can prevent the extension from loading; check the mode indicator before use.

Run `npm test` with Node 22.18+ from this directory.
