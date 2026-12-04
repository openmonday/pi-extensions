// models.json access: comment-preserving edits, atomic writes, and a backup
// before every write (used to roll back when pi rejects the result).
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ModelEntry } from "./build.ts";
import { applyJsonEdits, type JSONPath, parseJsonc } from "./jsonc.ts";

export interface ProviderEntry {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  api?: string;
  headers?: Record<string, string>;
  models?: ModelEntry[];
  modelOverrides?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ModelsDoc {
  providers: Record<string, ProviderEntry>;
  [key: string]: unknown;
}

const MODELS_SKELETON = `{\n  "$schema": "https://pi.dev/schemas/models.schema.json",\n  "providers": {}\n}\n`;
const MAX_BACKUPS = 20;

function atomicWrite(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

export class Store {
  readonly modelsPath: string;
  readonly backupDir: string;
  readonly agentDir: string;

  constructor(agentDir: string, backupDir = join(agentDir, "extensions", "pi-relay", "backups")) {
    this.agentDir = agentDir;
    this.modelsPath = join(agentDir, "models.json");
    this.backupDir = backupDir;
  }

  readModelsText(): string {
    return existsSync(this.modelsPath) ? readFileSync(this.modelsPath, "utf8") : MODELS_SKELETON;
  }

  readModels(): ModelsDoc {
    const data = parseJsonc<ModelsDoc>(this.readModelsText(), "models.json") ?? { providers: {} };
    if (!data.providers || typeof data.providers !== "object") data.providers = {};
    return data;
  }

  /** Apply edits to models.json. Returns the backup path (undefined if the file did not exist). */
  editModels(edits: Array<[JSONPath, unknown]>): string | undefined {
    let text = this.readModelsText();
    parseJsonc(text, "models.json"); // refuse to touch a broken file
    if (!/"providers"\s*:/.test(text)) text = applyJsonEdits(text, [[["providers"], {}]]);
    const next = applyJsonEdits(text, edits);
    const backup = this.backup();
    atomicWrite(this.modelsPath, next);
    return backup;
  }

  backup(): string | undefined {
    if (!existsSync(this.modelsPath)) return undefined;
    mkdirSync(this.backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    let path = join(this.backupDir, `models-${stamp}.json`);
    for (let i = 1; existsSync(path); i++) path = join(this.backupDir, `models-${stamp}-${i}.json`);
    copyFileSync(this.modelsPath, path);
    for (const old of this.listBackups().slice(MAX_BACKUPS)) rmSync(old, { force: true });
    return path;
  }

  /** Newest first. */
  listBackups(): string[] {
    if (!existsSync(this.backupDir)) return [];
    return readdirSync(this.backupDir)
      .filter((f) => /^models-.*\.json$/.test(f))
      .sort()
      .reverse()
      .map((f) => join(this.backupDir, f));
  }

  /** Restore a backup and delete it, so repeated undos walk further back. */
  restore(path: string) {
    atomicWrite(this.modelsPath, readFileSync(path, "utf8"));
    rmSync(path, { force: true });
  }
}
