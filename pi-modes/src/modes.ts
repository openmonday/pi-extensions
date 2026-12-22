import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Mode } from './config.ts';

const key = 'pi-modes';
const native: Mode = { description: 'Native Pi session' };

function buildRules(
  selectedTools: string[],
  toolGuidelines: Record<string, string[]>,
  promptGuidelines: string[],
) {
  const rules: string[] = [];
  const seen = new Set<string>();
  const addRule = (rule: string) => {
    const normalized = rule.trim();
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    rules.push(normalized);
  };
  const hasBash = selectedTools.includes('bash');
  const hasPowerShell = selectedTools.includes('powershell');
  const hasGrep = selectedTools.includes('grep');
  const hasFind = selectedTools.includes('find');
  const hasLs = selectedTools.includes('ls');
  if ((hasBash || hasPowerShell) && !hasGrep && !hasFind && !hasLs) {
    if (hasBash && hasPowerShell) {
      addRule('Use bash or PowerShell for file operations like listing, searching, and finding files');
    } else if (hasPowerShell) {
      addRule('Use PowerShell for file operations like listing, searching, and finding files');
    } else {
      addRule('Use bash for file operations like ls, rg, find');
    }
  }
  for (const name of selectedTools) {
    for (const rule of toolGuidelines[name] ?? []) addRule(rule);
  }
  for (const rule of promptGuidelines) addRule(rule);
  addRule('Be concise in your responses');
  addRule('Show file paths clearly when working with files');
  return rules.map(rule => `- ${rule}`).join('\n');
}

export function registerModes(pi: ExtensionAPI, { modes, initial }: { modes: Map<string, Mode>; initial: string }) {
  let name = initial;
  let mode = modes.get(name)!;
  let locked = false;
  let original: string[] = [];
  const status = (ctx: ExtensionContext) => ctx.ui.setStatus(key, `${locked ? '' : ''} ${name}`);
  function apply(ctx: ExtensionContext, warn = false) {
    if (mode.tools) {
      const available = new Set(pi.getAllTools().map(t => t.name));
      const missing = mode.tools.filter(t => !available.has(t));
      pi.setActiveTools(mode.tools.filter(t => available.has(t)));
      if (warn && missing.length) ctx.ui.notify(`Unavailable tools: ${missing.join(', ')}`, 'warning');
    }
    status(ctx);
  }
  function save() { pi.appendEntry(key, { name, locked }); }
  async function applyModel(ctx: ExtensionContext, next: Mode) {
    if (next.model) {
      const slash = next.model.indexOf('/');
      const model = ctx.modelRegistry.find(next.model.slice(0, slash), next.model.slice(slash + 1));
      if (!model) {
        ctx.ui.notify(`Unknown model: ${next.model}`, 'error');
        return false;
      }
      if (ctx.model?.provider !== model.provider || ctx.model.id !== model.id) {
        try {
          if (!await pi.setModel(model)) {
            ctx.ui.notify(`No configured credentials for ${next.model}`, 'error');
            return false;
          }
        } catch (error) {
          ctx.ui.notify(`Cannot switch to ${next.model}: ${error}`, 'error');
          return false;
        }
      }
    }
    if (next.thinkingLevel !== undefined) {
      pi.setThinkingLevel(next.thinkingLevel);
      const actual = pi.getThinkingLevel();
      if (actual !== next.thinkingLevel)
        ctx.ui.notify(`Thinking level ${next.thinkingLevel} unavailable; using ${actual}.`, 'warning');
    }
    return true;
  }
  pi.events?.on('modes:list', (reply: unknown) => {
    if (typeof reply !== 'function') return;
    const snapshot = new Map<string, Mode>();
    for (const [id, spec] of modes) {
      snapshot.set(id, { ...spec, ...(spec.tools ? { tools: [...spec.tools] } : {}) });
    }
    (reply as (modes: ReadonlyMap<string, Mode>) => void)(snapshot);
  });
  pi.on('session_start', async (_, ctx) => {
    original = [...pi.getActiveTools()];
    // Leave ephemeral headless child sessions (e.g. in-process delegated sessions) untouched,
    // while preserving saved modes on interactive sessions and persisted forks (even headless).
    const isPersisted = Boolean(ctx.sessionManager.getSessionFile?.());
    if (!ctx.hasUI && !isPersisted && ctx.sessionManager.getHeader?.()?.parentSession) {
      name = 'native';
      mode = native;
      locked = true;
      return;
    }
    const entries = ctx.sessionManager.getEntries();
    const entry = entries.findLast(e => e.type === 'custom' && e.customType === key);
    const saved = entry?.type === 'custom' ? entry.data as { name: string; locked: boolean } : undefined;
    locked = !!saved?.locked || entries.some(e => e.type === 'message' && e.message.role === 'user');
    // Leave conversations created before installation untouched.
    name = saved?.name ?? (locked ? 'native' : initial);
    mode = !saved && locked ? native : modes.get(name) ?? { description: 'Missing mode', prompt: '', tools: [] };
    if (saved && !modes.has(name)) ctx.ui.notify(`Missing mode ${name}; tools disabled. Restore its configuration and /reload.`, 'error');
    apply(ctx, true);
    await applyModel(ctx, mode);
  });
  pi.on('session_tree', (_, ctx) => apply(ctx));
  pi.on('before_agent_start', (event, ctx) => {
    if (!locked) {
      locked = true;
      save();
    }
    apply(ctx);
    const opts = event.systemPromptOptions;
    if (mode.tools) opts.selectedTools = [...pi.getActiveTools()];
    if (mode.prompt === '') return { systemPrompt: '' };
    if (mode.prompt !== undefined) {
      const selectedTools = opts.selectedTools ?? [...pi.getActiveTools()];
      const hiddenTools = opts.hiddenTools ?? [];
      const declaredTools = selectedTools.filter(name => !hiddenTools.includes(name));
      const toolSnippets = opts.toolSnippets ?? {};
      const visibleTools = declaredTools.filter(name => !!toolSnippets[name]);
      const toolsText = visibleTools.length > 0
        ? visibleTools.map(name => `- ${name}: ${toolSnippets[name]}`).join('\n')
        : '(none)';
      opts.customPrompt = mode.prompt;
      opts.sections ??= {};
      opts.sections.tools = `${toolsText}\n\nAdditional tools may be available.`;
      opts.sections.rules = buildRules(declaredTools, opts.toolGuidelines ?? {}, opts.promptGuidelines ?? []);
    }
  });
  pi.on('tool_call', event => {
    if (mode.tools && !mode.tools.includes(event.toolName))
      return { block: true, reason: `${event.toolName} is disabled in ${name} mode.` };
  });
  let switching = false;
  async function select(ctx: ExtensionContext, choice?: string) {
    const blocked = () => {
      if (!locked && ctx.isIdle()) return false;
      ctx.ui.notify(`Mode ${name} is locked. Use /new to choose another mode.`, 'warning');
      return true;
    };
    if (blocked()) return;
    if (!choice) {
      const labels = [...modes].map(([id, m]) => `${id}  ${m.description}`);
      const selected = await ctx.ui.select(`Select mode (current: ${name})`, labels);
      if (!selected || blocked()) return;
      choice = selected.split(' ')[0];
    }
    const next = modes.get(choice);
    if (!next) return ctx.ui.notify(`Choose one of: ${[...modes.keys()].join(', ')}`, 'error');
    if (switching) return;
    switching = true;
    try {
      if (!await applyModel(ctx, next) || blocked()) return;
    } finally {
      switching = false;
    }
    if (!next.tools && mode.tools) pi.setActiveTools(original);
    name = choice;
    mode = next;
    apply(ctx, true);
    save();
  }
  pi.registerCommand('mode', {
    description: 'Choose a mode before the first message',
    handler: (args, ctx) => select(ctx, args.trim()),
  });
  pi.registerShortcut('alt+m', {
    description: 'Cycle session mode',
    handler: ctx => {
      const names = [...modes.keys()];
      return select(ctx, names[(names.indexOf(name) + 1) % names.length]);
    },
  });
}
