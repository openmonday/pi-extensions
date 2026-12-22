# pi-tap

Adds third-party API relays to pi like official providers. Each model gets its official parameters, and its price is the official price × the relay's multiplier.

## Files

Both live in `~/.pi/agent/extensions/pi-tap/`. They are JSON with comments, created on first use and re-read on every command.

- **`providers.json`**: your relays. Each entry becomes one provider in `~/.pi/agent/models.json`, with its `baseUrl` and protocol (`api`) written as they are:

  ```jsonc
  "fan-claude": { "name": "apikey.fan Claude", "baseUrl": "https://api.apikey.fan", "api": "anthropic-messages" },
  "fan-gpt": { "baseUrl": "https://api.apikey.fan/v1", "api": "openai-responses" },
  "fan-images": { "name": "apikey.fan Images", "baseUrl": "https://api.apikey.fan/v1beta", "api": "google-gemini-images" }
  ```

  A relay that speaks several protocols gets one entry per protocol. Image protocols (`google-gemini-images`, `openai-images`, `openrouter-images`, `openrouter-chat-images`) automatically infer `"type": "image"`; custom image protocols can set `"type": "image"` explicitly.

- **`model-presets.json`**: model parameters and official prices (USD per 1M tokens), keyed by model id. Write each entry like a model in pi's `models.json`, without `baseUrl`:

  ```jsonc
  "claude-opus-5.5": {
    "reasoning": true,
    "input": ["text", "image"],
    "contextWindow": 1000000,
    "maxTokens": 128000,
    "cost": { "input": 5, "output": 25, "cacheRead": 0.5, "cacheWrite": 6.25 }
  },
  "nano-banana-3": {
    "type": "image",
    "input": ["text", "image"],
    "output": ["image"],
    "cost": { "input": 2, "output": 12, "imageOutput": 120 }
  }
  ```

  Models not listed here use pi's built-in config and price when pi knows them. For such a model, list only the fields that should differ. Ids like `[官转]claude-opus-5.5` match too. A model found in neither place gets defaults (1M context window, 65,536 max tokens, text and image input) and no price.

## Commands

- **`/tap`**: pick a relay from `providers.json`, then:
  1. Enter the API key. Leave it empty to keep the current one.
  2. pi-tap fetches the relay's model list. Tick the models to import; each is tagged `preset` or `pi` by where its config comes from.
  3. Enter the price multiplier, e.g. `0.5`. Leave it empty to keep the current one. You confirm each model's official and new price before anything is saved.

  Running it again on the same relay refreshes the model list and parameters. It keeps each model's name and any extra fields you added.
- **`/price`**: change a relay's multiplier in `models.json`. New prices are the official prices × the new multiplier. Models without an official price are left alone.
- **`/untap`**: remove a relay, with its key and models, from `models.json`.

Every write keeps the comments in `models.json`. A backup goes to `~/.pi/agent/extensions/pi-tap/backups/`, and the change is rolled back if pi rejects it.

pi's own `/login` and `/logout` are unchanged. pi has no setting to hide built-in commands. `~/.pi/agent/models-store.json` is pi's cache of built-in providers' model lists; pi-tap does not write to it.
