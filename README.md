# pi-extensions

<p align="center">
  <strong>A curated suite of 13 modular extensions for the <a href="https://pi.dev">Pi coding agent</a>.</strong><br/>
  Install only the extensions you need, or load the full suite in one command.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <a href="https://github.com/openmonday/pi-extensions/releases"><img src="https://img.shields.io/github/v/release/openmonday/pi-extensions?include_prereleases&label=release" alt="GitHub Release" /></a>
  <a href="https://pi.dev"><img src="https://img.shields.io/badge/pi-extensions-6e56cf.svg" alt="Pi Extensions" /></a>
</p>

---

## Quick Start

### Option 1: Install individual extensions (Recommended)

Every extension is an independent package under the `@openmonday` scope so you only add the tools and shortcuts you actually use:

```bash
pi install npm:@openmonday/pi-trans       # Bilingual translation + native selection popup
pi install npm:@openmonday/pi-ask         # Interactive batched multiple-choice TUI form
pi install npm:@openmonday/pi-btw         # /btw side-questions reusing KV cache
pi install npm:@openmonday/pi-notify      # Native macOS toast when Pi finishes
pi install npm:@openmonday/pi-team        # In-process subagents & multi-agent teams
pi install npm:@openmonday/pi-ui          # Minimalist Claude Code-style TUI
```

### Option 2: Install the entire suite

```bash
pi install git:github.com/openmonday/pi-extensions
```

---

## Extensions Overview

| Extension | npm Package | Description | Key Tools / Commands |
| --- | --- | --- | --- |
| [**pi-trans**](pi-trans/README.md) | `@openmonday/pi-trans` | Display-only bilingual translation with a native Rust/WebView selection popup | `Alt+A`, `Alt+S`, `Alt+T`, Right-click |
| [**pi-ask**](pi-ask/README.md) | `@openmonday/pi-ask` | Claude Code-style batched interactive multiple-choice question form | `ask_user` |
| [**pi-btw**](pi-btw) | `@openmonday/pi-btw` | Minimal side-question overlay that reuses the main session KV cache without polluting context | `/btw` |
| [**pi-notify**](pi-notify/README.md) | `@openmonday/pi-notify` | Claude-style native desktop toast when Pi finishes or needs input while you're in another app | Native Rust toast (macOS) + OSC fallback |
| [**pi-team**](pi-team/README.md) | `@openmonday/pi-team` | In-process child agents and multi-agent collaboration teams on a shared board | `agent`, `team`, `get_agent`, `steer_team` |
| [**pi-web-search**](pi-web-search/README.md) | `@openmonday/pi-web-search` | Multi-provider web search (zero-config Exa/Codex + 30+ providers), URL/PDF/GitHub fetch, video understanding, and MCP server | `web_search`, `fetch_content`, `get_search_content` |
| [**pi-context7**](pi-context7/README.md) | `@openmonday/pi-context7` | Fetch up-to-date library & framework docs directly via Context7 | `use_context7` |
| [**pi-ui**](pi-ui) | `@openmonday/pi-ui` | Minimalist Claude Code-style TUI: borderless tool cards, auto-grouped tools, rich diffs, two-line footer, `/context` | `/context` |
| [**pi-modes**](pi-modes/README.md) | `@openmonday/pi-modes` | Switchable agent modes (`minimal`, `web`, `plan`, `code`) with custom prompts & tool allowlists | `/mode`, `Alt+M` |
| [**pi-image**](pi-image/README.md) | `@openmonday/pi-image` | Native image generation & editing (`google-gemini-images`, `openai-images`) | `generate_image` |
| [**pi-commands**](pi-commands/README.md) | `@openmonday/pi-commands` | Turn your own shell commands and scripts into reusable `/` slash commands | `commands.json` |
| [**pi-tap**](pi-tap/README.md) | `@openmonday/pi-tap` | Add third-party API relays like official providers with official presets × multiplier pricing | `/tap`, `/price`, `/untap` |
| [**pi-caffeinate**](pi-caffeinate/README.md) | `@openmonday/pi-caffeinate` | Prevent macOS idle sleep while the agent is running while letting the display turn off | `/caffeinate` |

---

## Showcase

### `pi-trans` — Bilingual Translation & Native Selection Panel

Appends display-only translations below each Markdown block without touching session history or agent context, plus a lightweight native Rust/WebView floating card on right-click (macOS & Windows).

![pi-trans bilingual translation and floating selection panel](docs/images/pi-trans.jpg)

### `pi-ask` — Interactive Batched Questions (`ask_user`)

Lets the agent batch multiple design decisions into a single tabbed TUI form with preselected recommended options and free-text fallback.

![pi-ask interactive TUI form](docs/images/pi-ask.jpg)

### `pi-btw` — Zero-Pollution Side Questions (`/btw`)

Ask quick side questions in a floating overlay that reuses your main session's KV cache without adding noise to the main conversation.

![pi-btw side-question overlay](docs/images/pi-btw.jpg)

### `pi-notify` — Native Desktop Toast (Light & Dark)

A borderless, always-on-top native toast card (macOS) that follows system appearance and only appears when you're working in another app—clicking it jumps straight back to your terminal.

| Light | Dark |
| :---: | :---: |
| ![pi-notify light desktop toast](docs/images/pi-notify-light.jpg) | ![pi-notify dark desktop toast](docs/images/pi-notify-dark.jpg) |

### `pi-team` — Multi-Agent Collaboration & `/teams` Browser

Run in-process child agents or multi-agent teams (`coder`, `reviewer`, etc.) that iterate on a shared board until consensus, rendered with clean borderless tool cards.

![pi-team multi-agent collaboration](docs/images/pi-team.jpg)

Open `/teams` at any time to browse live or archived team threads, switch between `[Chat]` and `Activity` tabs, cycle across teams (`[` / `]`), or steer a running team directly.

![pi-team /teams interactive browser](docs/images/pi-teams-overlay.jpg)

### `pi-ui` — Minimalist Claude Code-Style TUI & Auto Tool Grouping

Animated Braille moon header, borderless tool cards, word-level syntax-highlighted diffs, `/context`, and a quiet two-line footer showing branch, model, context gauge, cost, and cache hit rate.

![pi-ui minimalist Claude Code-style TUI](docs/images/pi-ui.jpg)

Consecutive non-diff tool calls (`Read`, `Grep`, `Find`, `Bash`, etc.) automatically fold into a compact `Multiple Tools` tree while keeping `Edit` / `Write` diff cards standalone.

![pi-ui auto-grouped Multiple Tools tree](docs/images/pi-ui-tool-group.jpg)

---

## Prebuilt Native Helpers (GitHub Releases)

Two extensions include optional lightweight Rust native helpers (using system WKWebView / WebView2 instead of Electron):

- **`pi-trans-panel`** (`pi-trans`) — `darwin-arm64`, `darwin-x64`, `win32-x64`, `win32-arm64`
- **`pi-notify-toast`** (`pi-notify`) — `darwin-arm64`, `darwin-x64`

You can download prebuilt binaries from the [GitHub Releases](https://github.com/openmonday/pi-extensions/releases) page to avoid compiling locally with Rust, or let the extension build them automatically in the background on first run.

---

## Development & Publishing

```bash
# Install dependencies across all workspaces
npm install

# Run tests for a specific extension
npm test --workspace=@openmonday/pi-ask

# Dry-run npm publish for all packages
node scripts/publish-npm.mjs --dry-run
```

Pushing a version tag (e.g. `git tag v0.1.0 && git push origin v0.1.0`) triggers [`.github/workflows/release.yml`](.github/workflows/release.yml) to build all native helper binaries, publish a GitHub Release, and publish updated packages to npm (when `NPM_TOKEN` is configured).

---

## License

[MIT](LICENSE) © 2026 openmonday
