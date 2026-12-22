import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.ts';
import { registerModes } from '../src/modes.ts';

function setup(t, entries = [], overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-modes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig(dir);
  for (const [id, props] of Object.entries(overrides)) Object.assign(config.modes.get(id), props);
  const handlers = {};
  const state = { thinking: 'low', warnings: [] };
  let tools = ['bash', 'read'];
  const ctx = { sessionManager: { getEntries: () => entries }, isIdle: () => true,
    modelRegistry: { find: (provider, id) => ['test', 'TokenFlux · Gemini'].includes(provider) ? { provider, id } : undefined },
    ui: { setStatus(_, value) { state.status = value; }, notify(message) { state.warnings.push(message); } } };
  registerModes({
    on: (event, fn) => handlers[event] = fn,
    registerCommand: (_, cmd) => handlers.select = cmd.handler,
    registerShortcut(key, shortcut) { handlers[key] = shortcut.handler; },
    async setModel(model) { ctx.model = model; state.thinking = 'medium'; return true; },
    getThinkingLevel: () => state.thinking,
    setThinkingLevel(level) { state.thinking = level; },
    getActiveTools: () => tools,
    setActiveTools: names => tools = names,
    getAllTools: () => [...config.modes.get('plan').tools, 'bash'].map(name => ({ name })),
    appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
  }, config);
  const ready = handlers.session_start({}, ctx);
  return { handlers, dir, entries, ready, ctx, state, tools: () => tools, select: name => handlers.select(name, ctx),
    run: (systemPromptOptions = {}) => {
      const event = { systemPromptOptions };
      const result = handlers.before_agent_start(event, ctx);
      return { result, systemPromptOptions: event.systemPromptOptions };
    } };
}

test('minimal overrides dynamic activation and blocks indirect execution', t => {
  const s = setup(t);
  assert.deepEqual(s.tools(), []);
  s.tools().push('web_enable');
  assert.equal(s.run().result.systemPrompt, '');
  assert.deepEqual(s.tools(), []);
  assert.equal(s.handlers.tool_call({ toolName: 'codemode' }).block, true);
});
test('explicit tool lists, native restoration and first-run lock across resume', async t => {
  const s = setup(t);
  await s.select('web');
  assert.deepEqual(s.tools(), ['web_search', 'fetch_content', 'get_search_content']);
  const web = s.tools();
  await s.select('code');
  assert.deepEqual(s.tools(), ['bash', 'read']);
  await s.select('plan');
  assert.deepEqual(s.tools(), [...web, 'read', 'grep', 'find', 'ls']);
  const planRun = s.run({
    toolSnippets: { read: 'Read file contents', web_search: 'Web research.', bash: 'Execute bash commands' },
    toolGuidelines: { read: ['Use read to examine files instead of cat or sed.'], bash: ['Bash guideline'] },
    promptGuidelines: ['Available mode presets: code, plan'],
    contextFiles: [{ path: '/proj/AGENTS.md', content: 'Project rules' }],
  });
  assert.equal(planRun.result, undefined);
  assert.match(planRun.systemPromptOptions.customPrompt, /read-only/);
  assert.match(planRun.systemPromptOptions.customPrompt, /Use Context7/);
  assert.match(planRun.systemPromptOptions.sections.tools, /- read: Read file contents/);
  assert.match(planRun.systemPromptOptions.sections.tools, /- web_search: Web research\./);
  assert.doesNotMatch(planRun.systemPromptOptions.sections.tools, /bash/);
  assert.match(planRun.systemPromptOptions.sections.rules, /Use read to examine files instead of cat or sed\./);
  assert.match(planRun.systemPromptOptions.sections.rules, /Available mode presets: code, plan/);
  assert.doesNotMatch(planRun.systemPromptOptions.sections.rules, /Bash guideline/);
  assert.deepEqual(planRun.systemPromptOptions.contextFiles, [{ path: '/proj/AGENTS.md', content: 'Project rules' }]);
  await s.select('code');
  assert.ok(!s.tools().includes('bash'));
  const resumed = setup(t, s.entries);
  await resumed.select('minimal');
  assert.deepEqual(resumed.tools(), s.tools());
  assert.equal(resumed.handlers.tool_call({ toolName: 'read' }), undefined);
});
test('code mode sets customPrompt and preserves tools, rules, and project context without Pi docs', async t => {
  const s = setup(t);
  await s.select('code');
  const codeRun = s.run({
    selectedTools: ['bash', 'read'],
    hiddenTools: [],
    toolSnippets: { bash: 'Execute bash commands', read: 'Read file contents' },
    toolGuidelines: { read: ['Use read to examine files instead of cat or sed.'] },
    promptGuidelines: ['Extension guideline'],
    contextFiles: [{ path: '/proj/AGENTS.md', content: 'Project rules' }],
  });
  assert.equal(codeRun.result, undefined);
  assert.match(codeRun.systemPromptOptions.customPrompt, /coding assistant/);
  assert.match(codeRun.systemPromptOptions.customPrompt, /Use Context7/);
  assert.match(codeRun.systemPromptOptions.sections.tools, /- bash: Execute bash commands/);
  assert.match(codeRun.systemPromptOptions.sections.tools, /- read: Read file contents/);
  assert.match(codeRun.systemPromptOptions.sections.rules, /Use bash for file operations like ls, rg, find/);
  assert.match(codeRun.systemPromptOptions.sections.rules, /Use read to examine files instead of cat or sed\./);
  assert.match(codeRun.systemPromptOptions.sections.rules, /Extension guideline/);
  assert.deepEqual(codeRun.systemPromptOptions.contextFiles, [{ path: '/proj/AGENTS.md', content: 'Project rules' }]);
});
test('existing conversations stay native and locked', async t => {
  const s = setup(t, [{ type: 'message', message: { role: 'user' } }]);
  await s.select('minimal');
  assert.deepEqual(s.tools(), ['bash', 'read']);
  assert.equal(s.run().result, undefined);
});
test('changing web does not change plan', t => {
  const { dir } = setup(t);
  const file = join(dir, 'modes.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  config.modes.web.tools = [];
  writeFileSync(file, JSON.stringify(config));
  const { modes } = loadConfig(dir);
  assert.deepEqual(modes.get('web').tools, []);
  assert.ok(modes.get('plan').tools.includes('web_search'));
});

test('Alt+M applies model before thinking, preserves nested IDs and respects lock', async t => {
  const overrides = { minimal: { model: undefined, thinkingLevel: 'off' }, web: { model: 'test/org/model', thinkingLevel: 'high' } };
  const s = setup(t, [], overrides);
  await s.ready;
  assert.equal(s.state.thinking, 'off');
  await s.handlers['alt+m'](s.ctx);
  assert.deepEqual(s.ctx.model, { provider: 'test', id: 'org/model' });
  assert.equal(s.state.thinking, 'high');
  assert.equal(s.state.status, ' web');
  s.run();
  await s.select('minimal');
  assert.equal(s.state.status, ' web');
  assert.equal(s.state.thinking, 'high');
  const resumed = setup(t, s.entries, overrides);
  await resumed.ready;
  assert.deepEqual(resumed.ctx.model, s.ctx.model);
  assert.equal(resumed.state.thinking, 'high');
});

test('unknown model cancels selection without changing tools or thinking', async t => {
  const s = setup(t, [], { minimal: { model: undefined, thinkingLevel: undefined }, code: { model: 'unknown/id', thinkingLevel: 'high' } });
  await s.select('code');
  assert.deepEqual(s.tools(), []);
  assert.equal(s.state.thinking, 'low');
  assert.match(s.state.warnings.at(-1), /Unknown model/);
  assert.equal(s.entries.length, 0);
});

test('mode config validates model and thinkingLevel', t => {
  const { dir } = setup(t);
  const file = join(dir, 'modes.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  const mode = config.modes.web;
  mode.model = 'test/id';
  mode.thinkingLevel = 'high';
  const read = () => {
    writeFileSync(file, JSON.stringify(config));
    return loadConfig(dir).modes.get('web');
  };
  assert.equal(read().model, mode.model);
  assert.equal(read().thinkingLevel, 'high');
  mode.thinkingLevel = 'extreme';
  assert.throws(read, /Invalid thinkingLevel/);
  mode.model = 'missing-provider';
  assert.throws(read, /Invalid model/);
});

test('minimal and web default to TokenFlux Gemini with medium thinking', async t => {
  const s = setup(t);
  await s.ready;
  const expected = { provider: 'TokenFlux · Gemini', id: 'gemini-4-hydrogen' };
  assert.deepEqual(s.ctx.model, expected);
  assert.equal(s.state.thinking, 'medium');
  s.ctx.model = undefined;
  s.state.thinking = 'low';
  await s.select('web');
  assert.deepEqual(s.ctx.model, expected);
  assert.equal(s.state.thinking, 'medium');
});

test('headless child sessions stay native while interactive forks preserve saved modes, and modes:list exposes snapshots', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-modes-child-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig(dir);
  const handlers = {};
  const bus = new Map();
  let tools = ['bash', 'read'];
  const ctx = {
    hasUI: false,
    sessionManager: {
      getEntries: () => [],
      getHeader: () => ({ parentSession: 'parent-123' }),
    },
    isIdle: () => true,
    model: { provider: 'custom', id: 'child-model' },
    modelRegistry: { find: () => ({ provider: 'TokenFlux · Gemini', id: 'gemini-4-hydrogen' }) },
    ui: { setStatus() {}, notify() {} },
  };
  let setModelCalls = 0;
  registerModes({
    on: (event, fn) => handlers[event] = fn,
    events: { on: (ch, fn) => bus.set(ch, fn) },
    registerCommand() {},
    registerShortcut() {},
    async setModel() { setModelCalls++; return true; },
    getThinkingLevel: () => 'high',
    setThinkingLevel() {},
    getActiveTools: () => tools,
    setActiveTools: names => tools = names,
    getAllTools: () => [{ name: 'bash' }, { name: 'read' }],
    appendEntry() {},
  }, config);
  await handlers.session_start({}, ctx);
  assert.equal(setModelCalls, 0);
  assert.deepEqual(tools, ['bash', 'read']);
  assert.equal(handlers.before_agent_start({ systemPromptOptions: {} }, ctx), undefined);
  assert.equal(handlers.tool_call({ toolName: 'bash' }), undefined);

  // Interactive or headless persisted /fork still restores its saved read-only mode.
  for (const hasUI of [true, false]) {
    const forkHandlers = {};
    let forkTools = ['bash', 'read'];
    registerModes({
      on: (event, fn) => forkHandlers[event] = fn,
      registerCommand() {},
      registerShortcut() {},
      async setModel() { return true; },
      getThinkingLevel: () => 'medium',
      setThinkingLevel() {},
      getActiveTools: () => forkTools,
      setActiveTools: names => forkTools = names,
      getAllTools: () => [...config.modes.get('plan').tools, 'bash'].map(name => ({ name })),
      appendEntry() {},
    }, config);
    await forkHandlers.session_start({}, {
      hasUI,
      sessionManager: {
        getSessionFile: () => '/tmp/forked.jsonl',
        getEntries: () => [{ type: 'custom', customType: 'pi-modes', data: { name: 'plan', locked: true } }],
        getHeader: () => ({ parentSession: 'parent-123' }),
      },
      isIdle: () => true,
      modelRegistry: { find: () => undefined },
      ui: { setStatus() {}, notify() {} },
    });
    assert.ok(!forkTools.includes('bash'));
    assert.equal(forkHandlers.tool_call({ toolName: 'bash' }).block, true);
  }

  let snapshot;
  bus.get('modes:list')(m => { snapshot = m; });
  assert.ok(snapshot instanceof Map);
  assert.equal(snapshot.get('web').model, 'TokenFlux · Gemini/gemini-4-hydrogen');
  snapshot.get('web').tools.push('mutated');
  assert.ok(!config.modes.get('web').tools.includes('mutated'));
});
