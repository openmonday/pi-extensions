import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Mode } from './config.ts';

const key = 'pi-modes';
const native: Mode = { description: 'Native Pi session' };

export function registerModes(pi: ExtensionAPI, { modes, initial }: { modes: Map<string, Mode>; initial: string }) {
  let name = initial;
  let mode = modes.get(name)!;
  let locked = false;
  let original: string[] = [];
  const status = (ctx: ExtensionContext) => ctx.ui.setStatus(key, `${locked ? '◆' : '◇'} ${name}`);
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
  pi.on('session_start', (_, ctx) => {
    original = [...pi.getActiveTools()];
    const entries = ctx.sessionManager.getEntries();
    const entry = entries.findLast(e => e.type === 'custom' && e.customType === key);
    const saved = entry?.type === 'custom' ? entry.data as { name: string; locked: boolean } : undefined;
    locked = !!saved?.locked || entries.some(e => e.type === 'message' && e.message.role === 'user');
    // Leave conversations created before installation untouched.
    name = saved?.name ?? (locked ? 'native' : initial);
    mode = !saved && locked ? native : modes.get(name) ?? { description: 'Missing mode', prompt: '', tools: [] };
    if (saved && !modes.has(name)) ctx.ui.notify(`Missing mode ${name}; tools disabled. Restore its configuration and /reload.`, 'error');
    apply(ctx, true);
  });
  pi.on('session_tree', (_, ctx) => apply(ctx));
  pi.on('before_agent_start', (event, ctx) => {
    if (!locked) {
      locked = true;
      save();
    }
    apply(ctx);
    if (mode.tools) event.systemPromptOptions.selectedTools = [...pi.getActiveTools()];
    if (mode.prompt !== undefined) return { systemPrompt: mode.prompt };
  });
  pi.on('tool_call', event => {
    if (mode.tools && !mode.tools.includes(event.toolName))
      return { block: true, reason: `${event.toolName} is disabled in ${name} mode.` };
  });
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
  pi.registerShortcut('ctrl+shift+m', {
    description: 'Cycle session mode',
    handler: ctx => {
      const names = [...modes.keys()];
      return select(ctx, names[(names.indexOf(name) + 1) % names.length]);
    },
  });
}
