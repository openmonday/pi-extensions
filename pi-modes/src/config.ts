import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Mode = { description: string; prompt?: string; tools?: string[] };
type Spec = { description?: string; prompt?: string; promptFile?: string; tools?: string[] | 'native' };

export function loadConfig(dir: string) {
  for (const file of ['modes.json', 'prompts/plan.md']) {
    const target = join(dir, file);
    if (!existsSync(target)) {
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(fileURLToPath(new URL('../' + file, import.meta.url)), target);
    }
  }
  const config: { default: string; modes: Record<string, Spec> } = JSON.parse(readFileSync(join(dir, 'modes.json'), 'utf8'));
  const modes = new Map<string, Mode>();
  if (!Object.hasOwn(config.modes, config.default)) throw new Error(`Unknown default mode: ${config.default}`);
  for (const [name, spec] of Object.entries(config.modes)) {
    if (!/^[\w-]+$/.test(name)) throw new Error(`Invalid mode name: ${name}`);
    const tools = spec.tools ?? [];
    if (tools !== 'native' && (!Array.isArray(tools) || tools.some(t => typeof t !== 'string' || !t)))
      throw new Error(`Invalid tools for ${name}`);
    if (spec.promptFile && spec.prompt !== undefined) throw new Error(`Conflicting prompts for ${name}`);
    const prompt = spec.promptFile ? readFileSync(join(dir, spec.promptFile), 'utf8') : spec.prompt;
    if (prompt !== undefined && typeof prompt !== 'string') throw new Error(`Invalid prompt for ${name}`);
    modes.set(name, {
      description: spec.description ?? name,
      prompt: spec.prompt === 'native' ? undefined : prompt ?? '',
      tools: tools === 'native' ? undefined : [...new Set(tools)],
    });
  }
  return { modes, initial: config.default };
}
