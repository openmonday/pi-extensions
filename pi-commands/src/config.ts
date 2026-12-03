// Pure helpers: config parsing, merging, argument handling. No pi imports so they are easy to test.

export const MODES = ["show", "send", "insert"] as const;
export type Mode = (typeof MODES)[number];
export type Scope = "global" | "project";

export interface CommandSpec {
  name: string;
  description?: string;
  /** Shell string run with `bash -c` (JSON commands). */
  command?: string;
  /** Executable path (script-directory commands). */
  file?: string;
  mode: Mode;
  /** Timeout in seconds; 0 disables. */
  timeout: number;
  scope: Scope;
  source: string;
}

export const DEFAULT_TIMEOUT = 60;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;

export function isValidName(name: string): boolean {
  return NAME_RE.test(name);
}

function asMode(value: unknown, fallback: Mode): Mode {
  return typeof value === "string" && (MODES as readonly string[]).includes(value) ? (value as Mode) : fallback;
}

function asTimeout(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/**
 * Parse a commands.json document.
 * { "timeout"?: number, "mode"?: Mode, "commands": { name: "shell string" | { command, description?, mode?, timeout? } } }
 */
export function parseConfig(text: string, scope: Scope, source: string): { commands: CommandSpec[]; errors: string[] } {
  const errors: string[] = [];
  const commands: CommandSpec[] = [];
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return { commands, errors: [`${source}: invalid JSON (${(error as Error).message})`] };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { commands, errors: [`${source}: expected an object`] };
  }
  const root = data as Record<string, unknown>;
  const defaultTimeout = asTimeout(root.timeout, DEFAULT_TIMEOUT);
  const defaultMode = asMode(root.mode, "show");
  const entries = root.commands;
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    return { commands, errors: [`${source}: missing "commands" object`] };
  }
  for (const [name, raw] of Object.entries(entries as Record<string, unknown>)) {
    if (!isValidName(name)) {
      errors.push(`${source}: invalid command name "${name}"`);
      continue;
    }
    const entry = typeof raw === "string" ? { command: raw } : raw;
    if (!entry || typeof entry !== "object" || typeof (entry as any).command !== "string" || !(entry as any).command.trim()) {
      errors.push(`${source}: command "${name}" needs a non-empty "command" string`);
      continue;
    }
    const e = entry as Record<string, unknown>;
    if (e.mode !== undefined && asMode(e.mode, "show") !== e.mode) errors.push(`${source}: command "${name}" has unknown mode "${String(e.mode)}", using "${defaultMode}"`);
    commands.push({
      name,
      command: e.command as string,
      description: typeof e.description === "string" ? e.description : undefined,
      mode: asMode(e.mode, defaultMode),
      timeout: asTimeout(e.timeout, defaultTimeout),
      scope,
      source,
    });
  }
  return { commands, errors };
}

/**
 * Read metadata from a script's leading comment block:
 *   #!/usr/bin/env bash
 *   # Description of the command
 *   # mode: send
 *   # timeout: 120
 */
export function parseScriptHeader(text: string): { description?: string; mode?: Mode; timeout?: number } {
  const result: { description?: string; mode?: Mode; timeout?: number } = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length && i < 30; i++) {
    const line = lines[i].trim();
    if (i === 0 && line.startsWith("#!")) continue;
    if (line === "") continue;
    const m = /^(?:#|\/\/|--|;)\s?(.*)$/.exec(line);
    if (!m) break;
    const body = m[1].trim();
    const directive = /^(mode|timeout)\s*:\s*(\S+)\s*$/i.exec(body);
    if (directive) {
      const key = directive[1].toLowerCase();
      if (key === "mode") {
        const mode = asMode(directive[2], "show");
        if (mode === directive[2]) result.mode = mode;
      } else {
        const t = Number(directive[2]);
        if (Number.isFinite(t) && t >= 0) result.timeout = t;
      }
    } else if (!result.description && body) {
      result.description = body;
    }
  }
  return result;
}

/** Command name from a script filename: strip a single extension. */
export function scriptName(filename: string): string | undefined {
  if (filename.startsWith(".")) return undefined;
  const name = filename.replace(/\.[^.]+$/, "");
  return isValidName(name) ? name : undefined;
}

/** Later lists override earlier ones by name. Result sorted by name. */
export function mergeCommands(...lists: CommandSpec[][]): CommandSpec[] {
  const map = new Map<string, CommandSpec>();
  for (const list of lists) for (const c of list) map.set(c.name, c);
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Split an argument string like a POSIX shell would for words and quotes only
 * (no expansion): `a "b c" 'd e' f\ g` -> ["a", "b c", "d e", "f g"].
 */
export function splitArgs(input: string): string[] {
  const args: string[] = [];
  let current = "";
  let inWord = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
    } else if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < input.length && '"\\$`'.includes(input[i + 1])) current += input[++i];
      else current += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
    } else if (ch === "\\" && i + 1 < input.length) {
      current += input[++i];
      inWord = true;
    } else if (/\s/.test(ch)) {
      if (inWord) args.push(current);
      current = "";
      inWord = false;
    } else {
      current += ch;
      inWord = true;
    }
  }
  if (inWord || quote) args.push(current);
  return args;
}

/** True if the shell string already references positional parameters. */
export function usesArgs(command: string): boolean {
  return /\$(?:[@*#1-9]|\{[@*#1-9])/.test(command);
}

/**
 * Build the argv for running a command. Args are never interpolated into the
 * shell string; they are passed as positional parameters ($1, $@).
 * If the command does not reference them, `"$@"` is appended.
 */
export function buildInvocation(spec: Pick<CommandSpec, "name" | "command" | "file">, args: string[]): { program: string; argv: string[] } {
  if (spec.file) return { program: spec.file, argv: args };
  const command = spec.command ?? "";
  const script = usesArgs(command) ? command : `${command} "$@"`;
  return { program: "bash", argv: ["-c", script, spec.name, ...args] };
}

export function combineOutput(stdout: string, stderr: string): string {
  const out = stdout.replace(/\s+$/, "");
  const err = stderr.replace(/\s+$/, "");
  if (out && err) return `${out}\n\n[stderr]\n${err}`;
  return out || (err ? `[stderr]\n${err}` : "");
}

export function statusLine(code: number, killed: boolean, timedOut: boolean, aborted: boolean, ms: number): string {
  const secs = (ms / 1000).toFixed(1);
  if (aborted) return `aborted after ${secs}s`;
  if (timedOut) return `timed out after ${secs}s`;
  if (killed) return `killed after ${secs}s`;
  return code === 0 ? `ok in ${secs}s` : `exit ${code} in ${secs}s`;
}

/** Message sent to the agent in "send" mode. */
export function formatForAgent(display: string, status: string, output: string): string {
  return `Output of \`${display}\` (${status}):\n\n\`\`\`\n${output || "(no output)"}\n\`\`\``;
}
