import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { BorderedLoader, getAgentDir, truncateTail } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionCommandContext, ExecResult } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import {
  buildInvocation,
  combineOutput,
  DEFAULT_TIMEOUT,
  formatForAgent,
  mergeCommands,
  parseConfig,
  parseScriptHeader,
  scriptName,
  splitArgs,
  statusLine,
  type CommandSpec,
  type Scope,
} from "./config.ts";

const TYPE = "pi-commands";

interface RunDetails {
  name: string;
  args: string;
  status: string;
  ok: boolean;
  output: string;
}

function loadJson(path: string, scope: Scope, errors: string[]): CommandSpec[] {
  if (!existsSync(path)) return [];
  try {
    const parsed = parseConfig(readFileSync(path, "utf8"), scope, path);
    errors.push(...parsed.errors);
    return parsed.commands;
  } catch (error) {
    errors.push(`${path}: ${(error as Error).message}`);
    return [];
  }
}

function loadDir(dir: string, scope: Scope, errors: string[]): CommandSpec[] {
  if (!existsSync(dir)) return [];
  const out: CommandSpec[] = [];
  try {
    for (const entry of readdirSync(dir)) {
      const file = join(dir, entry);
      const name = scriptName(entry);
      if (!name || !statSync(file).isFile()) continue;
      try {
        accessSync(file, constants.X_OK);
      } catch {
        errors.push(`${file}: not executable (chmod +x), skipped`);
        continue;
      }
      let header: ReturnType<typeof parseScriptHeader> = {};
      try {
        header = parseScriptHeader(readFileSync(file, "utf8").slice(0, 4096));
      } catch {}
      out.push({ name, file, description: header.description, mode: header.mode ?? "show", timeout: header.timeout ?? DEFAULT_TIMEOUT, scope, source: file });
    }
  } catch (error) {
    errors.push(`${dir}: ${(error as Error).message}`);
  }
  return out;
}

/** Global config lives in ~/.pi/agent/extensions/pi-commands (or under PI_CODING_AGENT_DIR). */
export function globalConfigDir(): string {
  return join(getAgentDir(), "extensions", "pi-commands");
}

/** Precedence (later wins): global json, global scripts, project json, project scripts. */
export function loadCommands(cwd: string, configDir = globalConfigDir()): { commands: CommandSpec[]; errors: string[] } {
  const errors: string[] = [];
  const commands = mergeCommands(
    loadJson(join(configDir, "commands.json"), "global", errors),
    loadDir(join(configDir, "commands"), "global", errors),
    loadJson(join(cwd, ".pi", "commands.json"), "project", errors),
    loadDir(join(cwd, ".pi", "commands"), "project", errors),
  );
  return { commands, errors };
}

function describe(spec: CommandSpec): string {
  const base = spec.description ?? (spec.command ?? spec.file ?? "").trim();
  const tag = spec.mode === "show" ? "" : ` [${spec.mode}]`;
  return `${base}${tag}`;
}

export default function piCommands(pi: ExtensionAPI) {
  let current = new Map<string, CommandSpec>();
  const registered = new Set<string>();

  async function run(spec: CommandSpec, rawArgs: string, ctx: ExtensionCommandContext) {
    if (spec.scope === "project" && !ctx.isProjectTrusted()) {
      ctx.ui.notify(`/${spec.name} comes from project config (${spec.source}); trust the project (/trust) to run it.`, "warning");
      return;
    }
    const args = splitArgs(rawArgs);
    const { program, argv } = buildInvocation(spec, args);
    const timeoutMs = spec.timeout > 0 ? spec.timeout * 1000 : undefined;
    const display = `/${spec.name}${rawArgs.trim() ? ` ${rawArgs.trim()}` : ""}`;
    const started = Date.now();
    let aborted = false;

    const exec = (signal?: AbortSignal) => pi.exec(program, argv, { cwd: ctx.cwd, timeout: timeoutMs, signal });

    let result: ExecResult | undefined;
    let failure: Error | undefined;
    if (ctx.mode === "tui") {
      result = await ctx.ui.custom<ExecResult | undefined>((tui, theme, _kb, done) => {
        const loader = new BorderedLoader(tui, theme, `Running ${display}… (Esc to cancel)`);
        loader.onAbort = () => {
          aborted = true;
        };
        exec(loader.signal).then(done, (error: Error) => {
          failure = error;
          done(undefined);
        });
        return loader;
      });
    } else {
      ctx.ui.setStatus(TYPE, `running ${display}`);
      try {
        result = await exec();
      } catch (error) {
        failure = error as Error;
      } finally {
        ctx.ui.setStatus(TYPE, undefined);
      }
    }

    if (!result) {
      ctx.ui.notify(`${display} failed: ${failure?.message ?? "unknown error"}`, "error");
      return;
    }
    const elapsed = Date.now() - started;
    const timedOut = result.killed && !aborted && timeoutMs !== undefined && elapsed >= timeoutMs - 50;
    const status = statusLine(result.code, result.killed, timedOut, aborted, elapsed);
    if (aborted) {
      ctx.ui.notify(`${display} ${status}`, "info");
      return;
    }
    const truncation = truncateTail(combineOutput(result.stdout, result.stderr));
    const output = truncation.truncated ? `[… truncated, showing last ${truncation.outputLines} of ${truncation.totalLines} lines]\n${truncation.content}` : truncation.content;
    const ok = result.code === 0 && !result.killed;
    const details: RunDetails = { name: spec.name, args: rawArgs.trim(), status, ok, output };

    switch (spec.mode) {
      case "insert": {
        if (!ok) ctx.ui.notify(`${display}: ${status}`, "warning");
        const existing = ctx.ui.getEditorText();
        const text = output.replace(/^\[stderr\]\n/, "");
        ctx.ui.setEditorText(existing ? `${existing.replace(/\s+$/, "")}\n${text}` : text);
        break;
      }
      case "send":
        pi.sendMessage<RunDetails>(
          { customType: TYPE, content: formatForAgent(display, status, output), display: true, details },
          { triggerTurn: true, deliverAs: "followUp" },
        );
        break;
      default:
        if (ctx.mode === "tui") pi.appendEntry<RunDetails>(TYPE, details);
        else ctx.ui.notify(`${display} (${status})\n${output}`, ok ? "info" : "warning");
    }
  }

  function apply(cwd: string, notify?: (msg: string) => void) {
    const { commands, errors } = loadCommands(cwd);
    current = new Map(commands.map((c) => [c.name, c]));
    for (const spec of commands) {
      if (registered.has(spec.name)) continue;
      registered.add(spec.name);
      const name = spec.name;
      pi.registerCommand(name, {
        description: describe(spec),
        handler: async (args, ctx) => {
          const live = current.get(name);
          if (!live) {
            ctx.ui.notify(`/${name} is no longer configured; run /reload to refresh the command list.`, "warning");
            return;
          }
          await run(live, args, ctx);
        },
      });
    }
    if (errors.length && notify) notify(`pi-commands:\n${errors.join("\n")}`);
  }

  const renderRun = (d: RunDetails | undefined, expanded: boolean, theme: any) => {
    if (!d) return undefined;
    const box = new Box(1, 1, (t: string) => theme.bg("customMessageBg", t));
    const head = `${theme.fg("accent", `/${d.name}${d.args ? ` ${d.args}` : ""}`)} ${theme.fg(d.ok ? "dim" : "error", `(${d.status})`)}`;
    box.addChild(new Text(head, 0, 0));
    const lines = (d.output || "(no output)").split("\n");
    const limit = 20;
    const shown = expanded || lines.length <= limit ? lines : lines.slice(-limit);
    if (shown.length < lines.length) box.addChild(new Text(theme.fg("dim", `… ${lines.length - shown.length} more lines (expand to view)`), 0, 0));
    box.addChild(new Text(shown.join("\n"), 0, 0));
    return box;
  };

  pi.registerEntryRenderer<RunDetails>(TYPE, (entry, { expanded }, theme) => renderRun(entry.data, expanded, theme));
  pi.registerMessageRenderer<RunDetails>(TYPE, (message, { expanded }, theme) => renderRun(message.details, expanded, theme));

  // Initial registration so commands exist before the first prompt; extensions are
  // re-instantiated on /reload and session switches, which re-reads the config.
  apply(process.cwd());

  pi.on("session_start", async (_event, ctx) => {
    apply(ctx.cwd, ctx.hasUI ? (msg) => ctx.ui.notify(msg, "warning") : undefined);
  });
}
