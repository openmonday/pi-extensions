import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SettingsDir } from "./config.ts";
import { relayFlow } from "./flow.ts";
import { Store } from "./store.ts";

export default function piRelay(pi: ExtensionAPI) {
  const store = new Store(getAgentDir());
  const dir = new SettingsDir(join(getAgentDir(), "extensions", "pi-relay"));
  pi.registerCommand("relay", {
    description: "Add or update a third-party API relay: paste a key, pick models, set a price multiplier",
    handler: async (_args, ctx) => {
      try {
        await relayFlow(store, dir, ctx);
      } catch (e) {
        ctx.ui.notify(`/relay: ${(e as Error).message}`, "error");
      }
    },
  });
}
