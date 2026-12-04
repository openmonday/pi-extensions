// pi-relay: add third-party API relays to pi like official providers.
// Relays come from providers.json, model parameters and official prices from
// model-presets.json (else pi's built-in catalog), priced at official × multiplier.
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionCommandContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { SettingsDir } from "./config.ts";
import { addRelay, removeRelay, repriceRelay } from "./flow.ts";
import { Store } from "./store.ts";

export default function piRelay(pi: ExtensionAPI) {
  const store = new Store(getAgentDir());
  const dir = new SettingsDir(join(getAgentDir(), "extensions", "pi-relay"));
  const commands: Array<[string, string, (ctx: ExtensionCommandContext) => Promise<void>]> = [
    ["add-relay", "Add or update a relay from providers.json: API key, models, price multiplier", (ctx) => addRelay(store, dir, ctx)],
    ["remove-relay", "Remove a relay provider from models.json", (ctx) => removeRelay(store, ctx)],
    ["reprice-relay", "Change a relay's price multiplier in models.json", (ctx) => repriceRelay(store, dir, ctx)],
  ];
  for (const [name, description, run] of commands) {
    pi.registerCommand(name, {
      description,
      handler: async (_args, ctx) => {
        try {
          await run(ctx);
        } catch (e) {
          ctx.ui.notify(`/${name}: ${(e as Error).message}`, "error");
        }
      },
    });
  }
}
