import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createCaffeinateController, isDisabled, type CaffeinateControllerOptions } from "./caffeinate.ts";

export function registerCaffeinate(pi: ExtensionAPI, options: CaffeinateControllerOptions = {}): void {
  const controller = createCaffeinateController({
    disabled: isDisabled(process.env.PI_CAFFEINATE_DISABLE),
    ...options,
  });

  // agent_start may fire multiple times within one run (retries, follow-ups); acquire() is idempotent.
  pi.on("agent_start", async () => {
    controller.acquire();
  });

  // agent_settled fires once Pi is truly idle (including after aborts, retries, and queued follow-ups).
  pi.on("agent_settled", async () => {
    controller.release();
  });

  pi.on("session_shutdown", async () => {
    controller.release();
  });

  pi.registerCommand("caffeinate", {
    description: "Toggle or inspect macOS idle-sleep prevention while the agent runs",
    handler: async (args, ctx) => {
      if (!controller.isSupported()) {
        ctx.ui.notify("pi-caffeinate is only supported on macOS", "info");
        return;
      }

      const cmd = args.trim().toLowerCase();
      if (cmd === "status") {
        const state = controller.isEnabled() ? "enabled" : "disabled";
        const lock = controller.isActive() ? "active (preventing idle sleep)" : "idle";
        const err = controller.getLastError();
        ctx.ui.notify(
          err ? `pi-caffeinate: ${state}, ${lock} (last error: ${err})` : `pi-caffeinate: ${state}, ${lock}`,
          err ? "warning" : "info",
        );
        return;
      }

      if (cmd === "on") {
        controller.setEnabled(true);
        ctx.ui.notify("pi-caffeinate enabled (macOS won't idle-sleep while the agent runs)", "info");
        return;
      }

      if (cmd === "off") {
        controller.setEnabled(false);
        ctx.ui.notify("pi-caffeinate disabled", "info");
        return;
      }

      if (cmd === "") {
        const enabled = controller.setEnabled(!controller.isEnabled());
        ctx.ui.notify(
          enabled
            ? "pi-caffeinate enabled (macOS won't idle-sleep while the agent runs)"
            : "pi-caffeinate disabled",
          "info",
        );
        return;
      }

      ctx.ui.notify("Usage: /caffeinate [on|off|status]", "info");
    },
  });
}

export default function (pi: ExtensionAPI): void {
  registerCaffeinate(pi);
}
