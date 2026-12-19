# pi-modes

Use `/mode` to open the picker, `/mode web` to choose directly, or Shift+Tab to cycle. The footer shows Nerd Font open and closed locks before and after the first run.

Pi reserves Shift+Tab for thinking by default. Move that action in `~/.pi/agent/keybindings.json` by adding `"app.thinking.cycle": "ctrl+shift+m"` and restart Pi. Otherwise Pi skips the extension shortcut.

Use `/new` to start over. Sessions with existing user messages and no saved mode keep their native behavior.

| Mode | System prompt | Tools |
| --- | --- | --- |
| minimal (default) | Empty | None |
| web | Empty | web_search, fetch_content, get_search_content |
| plan | prompts/plan.md | web plus read, grep, find, ls |
| code | Native | Original active tools |

## Configuration

Pi copies missing defaults into `~/.pi/agent/extensions/pi-modes/` on startup. Edit `modes.json` and `prompts/plan.md` there, then use `/reload`. The session stores the mode name and lock, not a snapshot of its definition. Editing a definition affects resumed sessions too.

Set `default` to a mode name. Each mode is independent. Set `description`, list all allowed tools in `tools`, and supply either `prompt` or `promptFile` (relative to the configuration directory). Use `[]` for no tools and `""` for an empty prompt. Use `"native"` for Pi's original prompt or tool selection. Missing tools are skipped with a warning; install pi-web-search for the web tools.

Optional per-mode settings in `modes.json` (example entry inside `modes`):

```json
"code": {
  "prompt": "native",
  "tools": "native",
  "model": "provider/model-id",
  "thinkingLevel": "high"
}
```

Use the exact provider and model ID from Pi. On session start and selection, the model is applied first, then `thinkingLevel` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). Omit `model` to keep the current model; omit `thinkingLevel` to leave thinking to Pi. Unsupported levels may be adjusted by Pi. A failed model switch cancels manual selection; on startup the configured tools and prompt still apply with a warning about the model.

Load after tool-registering extensions. The allowlist governs model tools, not user commands, other extensions, or provider-side instructions. It is not an operating-system sandbox. Invalid configuration can prevent the extension from loading; check the mode indicator before use.

Run `npm test` with Node 22.18+ from this directory.
