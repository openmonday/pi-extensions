import { spawn as nodeSpawn, type SpawnOptions } from "node:child_process";

export interface CaffeinateProcess {
  kill(signal?: NodeJS.Signals | number): boolean;
  unref?: () => void;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => CaffeinateProcess;

export interface CaffeinateControllerOptions {
  platform?: NodeJS.Platform;
  pid?: number;
  disabled?: boolean;
  spawn?: SpawnFn;
}

export interface CaffeinateController {
  isSupported(): boolean;
  isEnabled(): boolean;
  isActive(): boolean;
  getLastError(): string | undefined;
  acquire(): boolean;
  release(): boolean;
  setEnabled(enabled: boolean): boolean;
}

export function isDisabled(value: string | undefined): boolean {
  return value !== undefined && /^(1|true|yes|on)$/i.test(value.trim());
}

export function createCaffeinateController(options: CaffeinateControllerOptions = {}): CaffeinateController {
  const supported = (options.platform ?? process.platform) === "darwin";
  const pid = options.pid ?? process.pid;
  const spawnFn: SpawnFn = options.spawn ?? nodeSpawn;

  let enabled = !options.disabled;
  let running = false;
  let child: CaffeinateProcess | undefined;
  let lastError: string | undefined;

  const stopChild = (): boolean => {
    const proc = child;
    if (!proc) return false;
    child = undefined;
    try {
      proc.kill("SIGTERM");
    } catch {
      // Ignore races where the child already exited.
    }
    return true;
  };

  const startChild = (): boolean => {
    if (!supported || !enabled || child) return false;
    lastError = undefined;
    let proc: CaffeinateProcess;
    try {
      // -i prevents system idle sleep while allowing the display to turn off.
      // -w binds caffeinate's lifetime to Pi's PID so crashes leave no orphan.
      proc = spawnFn("/usr/bin/caffeinate", ["-i", "-w", String(pid)], { stdio: "ignore" });
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      return false;
    }
    child = proc;
    proc.on("error", (err) => {
      if (child === proc) {
        child = undefined;
        lastError = err.message;
      }
    });
    proc.on("exit", (code, signal) => {
      if (child === proc) {
        child = undefined;
        if (code !== 0 || signal !== null) {
          lastError = signal ? `exited with signal ${signal}` : `exited with code ${code}`;
        }
      }
    });
    proc.unref?.();
    return true;
  };

  return {
    isSupported: () => supported,
    isEnabled: () => enabled,
    isActive: () => child !== undefined,
    getLastError: () => lastError,
    acquire() {
      running = true;
      return startChild();
    },
    release() {
      running = false;
      return stopChild();
    },
    setEnabled(next: boolean) {
      enabled = next;
      if (!enabled) {
        lastError = undefined;
        stopChild();
      } else if (running) {
        startChild();
      }
      return enabled;
    },
  };
}
