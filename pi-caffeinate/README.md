# pi-caffeinate

Prevent macOS from entering idle sleep while the [Pi coding agent](https://pi.dev) is running, while still allowing the display to turn off (black screen / lock screen).

## Install

```bash
pi install npm:@openmonday/pi-caffeinate
```

Or from this repository root:

```bash
pi install ./pi-caffeinate
```

## Behavior

- **When active (`agent_start`):** Spawns macOS's built-in `caffeinate -i -w <pi_pid>`.
  - `-i` prevents system idle sleep without keeping the display awake, so your screen can turn off normally while the agent continues working.
  - `-w <pid>` binds `caffeinate`'s lifetime to Pi's process ID so even a crash or `SIGKILL` leaves no orphaned process.
- **When idle (`agent_settled` / `session_shutdown`):** Terminates the `caffeinate` child process immediately so macOS resumes normal sleep behavior.
- **Non-macOS platforms:** Gracefully no-ops without spawning any process.
- **Note on lid-closed sleep:** `caffeinate -i` keeps macOS awake when the display turns off or locks, but closing a MacBook lid without external power + display (clamshell mode) still triggers macOS sleep by default.

## Commands

| Command | Action |
| --- | --- |
| `/caffeinate` | Toggle sleep prevention on/off for the current session |
| `/caffeinate on` | Enable sleep prevention |
| `/caffeinate off` | Disable sleep prevention and release any active assertion |
| `/caffeinate status` | Show current enabled and assertion status |

## Configuration

| Env var | Default | Meaning |
| --- | --- | --- |
| `PI_CAFFEINATE_DISABLE` | unset | Set to `1`, `true`, `yes`, or `on` to start disabled |

## Development

```bash
npm test
npm run typecheck
```
