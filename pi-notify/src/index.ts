import { execFile } from "node:child_process";
import { basename, join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { bodyLines, firstLine, formatDuration, isDisabled, lastAssistantText, osascriptArgs, parseThreshold, shouldNotify, terminalBundleId, terminalSequence } from "./format.ts";
import { frontmostBundleId, prepareToast, showToast } from "./toast.ts";

function system(title: string, body: string): void {
  if (process.platform === "darwin") {
    // execFile with an argv array: no shell is involved; strings are escaped as AppleScript literals.
    execFile("osascript", osascriptArgs(title, body), (err) => {
      if (err) process.stdout.write(terminalSequence(title, body));
    });
  } else {
    process.stdout.write(terminalSequence(title, body));
  }
}

export default function (pi: ExtensionAPI) {
  const rawThreshold = process.env.PI_NOTIFY_THRESHOLD;
  const explicitThreshold = rawThreshold?.trim() ? parseThreshold(rawThreshold) : undefined;
  const terminal = process.platform === "darwin" ? terminalBundleId(process.env) : undefined;
  const useToast = process.platform === "darwin" && process.env.PI_NOTIFY_STYLE !== "system";
  let runStart: number | undefined;
  let lastText = "";

  const enabled = () => !isDisabled(process.env.PI_NOTIFY_DISABLE);
  const elapsed = () => (runStart === undefined ? 0 : Date.now() - runStart);
  const focused = async () => {
    if (!terminal) return undefined;
    const front = await frontmostBundleId();
    return front === undefined ? undefined : front === terminal;
  };
  const send = (cwd: string, body: string, meta: string) => {
    const project = basename(cwd);
    const toast = useToast && showToast({ title: project, meta, body: bodyLines(body) || "Done" }, terminal);
    if (!toast) system(`pi · ${project}`, firstLine(body) || "Done");
  };

  pi.on("session_start", async (_e, ctx) => {
    // Build (or locate) the native helper in the background; osascript is used until it is ready.
    if (useToast && ctx.hasUI && enabled()) prepareToast(join(getAgentDir(), "extensions", "pi-notify")).catch(() => {});
  });

  // agent_start/agent_end may repeat within one user run (retries, follow-ups); time from the first start.
  pi.on("agent_start", async () => {
    runStart ??= Date.now();
  });

  pi.on("agent_end", async (event) => {
    const text = lastAssistantText(event.messages);
    if (text) lastText = text;
  });

  // agent_settled = pi will not continue on its own; carries `aborted`.
  pi.on("agent_settled", async (event, ctx) => {
    const ms = elapsed();
    const text = lastText;
    runStart = undefined;
    lastText = "";
    if (event.aborted || !ctx.hasUI || !enabled()) return;
    if (shouldNotify(ms, await focused(), explicitThreshold)) send(ctx.cwd, text, `pi · ${formatDuration(ms)}`);
  });

  // Blocking UI prompt (e.g. ask_user): the agent is waiting on the user.
  pi.on("ui_prompt_start", async (event, ctx) => {
    if (!ctx.hasUI || !enabled() || runStart === undefined) return;
    if (shouldNotify(elapsed(), await focused(), explicitThreshold)) send(ctx.cwd, event.title || "Waiting for input", "pi · needs input");
  });
}
