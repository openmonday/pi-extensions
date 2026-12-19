import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Mode = { description: string; prompt?: string; tools?: string[] };
type Spec = { description?: string; extends?: string; prompt?: string; promptFile?: string; tools?: string[] | 'native' };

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
  const pending = new Set<string>();
  function resolve(name: string): Mode {
    const cached = modes.get(name);
    if (cached) return cached;
    if (!Object.hasOwn(config.modes, name) || pending.has(name) || !/^[\w-]+$/.test(name))
      throw new Error(`Unknown, invalid or circular mode: ${name}`);
    pending.add(name);
    const spec = config.modes[name];
    const base = spec.extends ? resolve(spec.extends) : undefined;
    const tools = spec.tools ?? (base && !base.tools ? 'native' : []);
    if (tools !== 'native' && (!Array.isArray(tools) || tools.some(t => typeof t !== 'string' || !t)))
      throw new Error(`Invalid tools for ${name}`);
    if (spec.promptFile && spec.prompt !== undefined) throw new Error(`Conflicting prompts for ${name}`);
    const prompt = spec.promptFile ? readFileSync(join(dir, spec.promptFile), 'utf8') : spec.prompt;
    if (prompt !== undefined && typeof prompt !== 'string') throw new Error(`Invalid prompt for ${name}`);
    const mode = {
      description: spec.description ?? name,
      prompt: spec.prompt === 'native' ? undefined : prompt ?? (base ? base.prompt : ''),
      tools: tools === 'native' ? undefined : [...new Set([...(base?.tools ?? []), ...tools])],
    };
    pending.delete(name);
    modes.set(name, mode);
    return mode;
  }
  Object.keys(config.modes).forEach(resolve);
  resolve(config.default);
  return { modes, initial: config.default };
}
