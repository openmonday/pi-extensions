# pi-relay

`/relay` adds a third-party API relay to pi, the way `/login` does for official providers:

1. Choose a relay you already configured, or add one by URL.
2. Paste the API key.
3. Tick the models to import. Models that pi's catalog knows are tagged "known".
4. Enter a price multiplier, e.g. `0.5`. Before anything is written, you confirm the official and new price of each model.

The relay is written to `~/.pi/agent/models.json` as one provider. Comments are kept, and the file is rolled back if pi rejects the change. Running `/relay` again on the same relay updates its model list and keeps your hand edits.

## Settings

How models are configured lives in `~/.pi/agent/extensions/pi-relay/`. Both files are JSON with comments, created on first use and re-read on every run:

- **`settings.json`**
  - `protocols`: maps model-id globs to protocols (anthropic-messages, openai-responses, google-generative-ai, openai-completions).
  - `catalog`: whether specs (context window, max tokens, thinking levels) come from pi's catalog.
  - `defaults`: the fields every model starts with.
  - `rules`: extra fields for matching models (for example, Opus thinking levels).
- **`prices.json`**: official prices (USD per 1M tokens) by model id or glob. The multiplier is applied to these. They win over pi's built-in prices. Prices taken from pi's catalog are added here when you import, so you can correct them later.
