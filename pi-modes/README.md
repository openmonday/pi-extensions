# pi-modes

Use `/mode` to open the picker, `/mode web` to choose directly, or Alt+M to cycle. The footer shows Nerd Font open and closed locks before and after the first run.

Shift+Tab remains reserved for Pi’s thinking level. On macOS, configure Option as Meta in your terminal if Option+M types `µ`.

Use `/new` to start over. Sessions with existing user messages and no saved mode keep their native behavior.

| Mode | System prompt | Tools |
| --- | --- | --- |
| minimal (default) | Empty (full override) | None |
| web | Empty (full override) | web_search, fetch_content, get_search_content |
| plan | prompts/plan.md (+ tools, rules, project context) | web plus read, grep, find, ls |
| code | prompts/code.md (+ tools, rules, project context) | Original active tools |

## Configuration

Pi copies missing defaults into `~/.pi/agent/extensions/pi-modes/` on startup. Edit `modes.json` and `prompts/*.md` there, then use `/reload`. The session stores the mode name and lock, not a snapshot of its definition. Editing a definition affects resumed sessions too.

Set `default` to a mode name. Each mode is independent. Set `description`, list all allowed tools in `tools`, and supply either `prompt` or `promptFile` (relative to the configuration directory). Use `[]` for no tools and `""` for a completely empty system prompt (omitting tools, rules, and project context). A non-empty `prompt` or `promptFile` replaces Pi's default preamble and `<docs>` while preserving `<tools>`, `<rules>`, and project `AGENTS.md` context. Use `"native"` for Pi's original prompt or tool selection. Missing tools are skipped with a warning; install pi-web-search for the web tools.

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
