# Pi Extensions Guidelines

## Extension Independence & Cross-Extension Cooperation

Every package under `extensions/pi-extensions/` is an independent Pi extension and must remain clean, self-contained, and free of dead compatibility code when installed on its own.

### Rules

- **No cross-extension compatibility shims:** Do not add code in Extension A that hardcodes Extension B's tool names, file paths, config schemas, private `Symbol.for(...)` keys, or alternate "standalone fallback" renderers. If removing another extension leaves dead branches behind, the coupling does not belong.
- **No cross-package imports:** Extensions (including their tests) must not import from sibling packages under `extensions/pi-extensions/`.
- **Cooperate only through Pi's public, generic mechanisms:**
  - **Tool rendering (`renderShell: "self"`):** An extension that wants custom tool rendering should own a single canonical renderer using Pi's `renderShell: "self"`. Generic UI extensions (such as `pi-ui`) should only special-case Pi's built-in tools and apply generic formatting to third-party tools while passing `renderShell: "self"` tools through untouched.
  - **UI / editor composition:** Compose through Pi's public `ctx.ui.getEditorComponent()` / `ctx.ui.setEditorComponent()` by wrapping the existing factory and decorating the returned editor instance, so extensions work in any load order without private cross-extension symbols.
  - **Optional capability discovery (`pi.events`):** When extensions can benefit from each other's data (for example, sharing configured model/tool presets), communicate through generic, provider-owned `pi.events` contracts. Both sides must remain meaningful on their own and gracefully no-op when no listener is registered.
  - **Lifecycle boundaries:** Rely on Pi's standard session metadata and events (such as `ctx.sessionManager.getHeader()?.parentSession`, `ctx.hasPendingMessages()`, `input` `{ action: "handled" }`, `ui_prompt_start`) rather than branching on sibling extension names.
