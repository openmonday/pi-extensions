import { execFile } from "node:child_process";
import { basename, join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatDuration, isDisabled, osascriptArgs, runStats, summaryBody, tildePath, parseThreshold, shouldNotify, terminalBundleId, terminalSequence } from "./format.ts";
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
  let tools = 0;
  let error = false;

  const enabled = () => !isDisabled(process.env.PI_NOTIFY_DISABLE);
  const elapsed = () => (runStart === undefined ? 0 : Date.now() - runStart);
  const focused = async () => {
    if (!terminal) return undefined;
    const front = await frontmostBundleId();
    return front === undefined ? undefined : front === terminal;
  };
  const send = (ctx: { cwd: string; model?: { id: string; name?: string } }, meta: string, status?: string) => {
    const project = basename(ctx.cwd);
    const model = ctx.model ? ctx.model.name || ctx.model.id : undefined;
    const body = summaryBody({ cwd: tildePath(ctx.cwd, process.env.HOME), model, tools, status });
    const toast = useToast && showToast({ title: project, meta, body }, terminal);
    if (!toast) system(`pi · ${project} · ${meta.replace(/^pi · /, "")}`, body.replace(/\n/g, " · "));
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
    const stats = runStats(event.messages);
    tools += stats.tools;
    error = stats.error;
  });

  // agent_settled = pi will not continue on its own; carries `aborted`.
  pi.on("agent_settled", async (event, ctx) => {
    const ms = elapsed();
    const failed = error;
    runStart = undefined;
    if (event.aborted || !ctx.hasUI || !enabled()) { tools = 0; error = false; return; }
    if (shouldNotify(ms, await focused(), explicitThreshold)) send(ctx, `pi · ${failed ? "failed" : "done"} · ${formatDuration(ms)}`, failed ? "⚠ Ended with an error" : undefined);
    tools = 0;
    error = false;
  });

  // Blocking UI prompt (e.g. ask_user): the agent is waiting on the user.
  pi.on("ui_prompt_start", async (event, ctx) => {
    if (!ctx.hasUI || !enabled() || runStart === undefined) return;
    if (shouldNotify(elapsed(), await focused(), explicitThreshold)) send(ctx, `pi · needs input · ${formatDuration(elapsed())}`, `❓ ${event.title || "Waiting for input"}`);
  });
}
