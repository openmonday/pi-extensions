import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.ts';
import { registerModes } from '../src/modes.ts';

function setup(t, entries = []) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-modes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig(dir);
  const handlers = {};
  let tools = ['bash', 'read'];
  const ctx = { sessionManager: { getEntries: () => entries }, isIdle: () => true,
    ui: { setStatus() {}, notify() {} } };
  registerModes({
    on: (event, fn) => handlers[event] = fn,
    registerCommand: (_, cmd) => handlers.select = cmd.handler,
    registerShortcut() {}, getActiveTools: () => tools,
    setActiveTools: names => tools = names,
    getAllTools: () => [...config.modes.get('plan').tools, 'bash'].map(name => ({ name })),
    appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
  }, config);
  handlers.session_start({}, ctx);
  return { handlers, dir, entries, tools: () => tools, select: name => handlers.select(name, ctx),
    run: () => handlers.before_agent_start({ systemPromptOptions: {} }, ctx) };
}

test('minimal overrides dynamic activation and blocks indirect execution', t => {
  const s = setup(t);
  assert.deepEqual(s.tools(), []);
  s.tools().push('web_enable');
  assert.equal(s.run().systemPrompt, '');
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
  assert.match(s.run().systemPrompt, /read-only/);
  await s.select('code');
  assert.ok(!s.tools().includes('bash'));
  const resumed = setup(t, s.entries);
  await resumed.select('minimal');
  assert.deepEqual(resumed.tools(), s.tools());
  assert.equal(resumed.handlers.tool_call({ toolName: 'read' }), undefined);
});
test('existing conversations stay native and locked', async t => {
  const s = setup(t, [{ type: 'message', message: { role: 'user' } }]);
  await s.select('minimal');
  assert.deepEqual(s.tools(), ['bash', 'read']);
  assert.equal(s.run(), undefined);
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
