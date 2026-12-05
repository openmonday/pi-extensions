# pi-notify

Desktop notifications for the [pi coding agent](https://pi.dev) when a run finishes or the agent waits for your input. It only notifies while you are working in another app.

## Install

From the repository root:

```bash
pi install ./pi-notify
```

## Behavior

- **When:** pi settles (`agent_settled`, after retries and follow-ups) or a blocking UI prompt opens (`ui_prompt_start`, e.g. `ask_user`). Aborted runs (Esc) and runs without a UI (`-p`, JSON mode) never notify.
- **Only when you're in another app (macOS):** the terminal app is taken from `__CFBundleIdentifier` (falling back to `TERM_PROGRAM`) and compared with the frontmost app (`lsappinfo`). If the terminal is in front, pi-notify stays quiet. If it isn't, the notification shows right away. If either app can't be found, pi-notify falls back to a 10 s minimum run time instead.
- **Claude-style toast (macOS):** a small native helper (`toast/`, Rust + Tao/Wry, system WebKit) shows a borderless, always-on-top card in the top-right of the screen with the mouse. It never takes focus. The card has an ivory/charcoal background that follows light/dark mode, a terracotta sparkle, the project name as a serif title, a status line (`pi · done · 2m 5s`, `failed`, or `needs input`), and a short summary: the working directory, the model, and how many tool calls the run made. The reply text is deliberately left out, because the toast is too small and short-lived to read it. It slides in and closes after about 6 s; hovering pauses the timer. Clicking it brings the terminal to the front. A new toast replaces the current one.
- **Helper binary:** this works the same way as pi-trans. A prebuilt `toast/bin/<platform>-<arch>/pi-notify-toast` is used if present. Otherwise, on session start, `cargo build --release --locked` runs once in the background into `~/.pi/agent/extensions/pi-notify/toast/<source-hash>/`.
- **Fallbacks:** until the helper is ready, or if it is unavailable (no Cargo, build failed, not macOS), pi-notify uses `osascript display notification`. If that fails, or on other platforms, it writes OSC 777 + OSC 9 + a terminal bell.

## Configuration

| Env var | Default | Meaning |
| --- | --- | --- |
| `PI_NOTIFY_THRESHOLD` | unset | Minimum run length in seconds. It always applies when set. If unset: `0` when focus detection works, `10` when it doesn't |
| `PI_NOTIFY_STYLE` | `toast` | `system` always uses the plain osascript/OSC notification |
| `PI_NOTIFY_DISABLE` | unset | `1`/`true` disables notifications |

## Development

```bash
npm test
npm run typecheck
cargo build --release --manifest-path toast/Cargo.toml   # manual helper build
./toast/target/release/pi-notify-toast '{"title":"demo","meta":"pi · 3s","body":"Hello"}'
```
