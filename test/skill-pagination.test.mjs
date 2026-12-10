import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { createSkillServer } from '../skill-engine.mjs';

const scope = 'a'.repeat(64), other = 'b'.repeat(64);
const token = 'c'.repeat(64);
const namespace = { agentKind: 'pi-desktop', profileId: scope };
const directory = fileURLToPath(new URL('../', import.meta.url));
const skills = Array.from({ length: 125 }, (_, index) => ({
  id: 'skill' + String(index + 1).padStart(3, '0'), name: 'Skill ' + (index + 1), status: 'active',
  version: 1, support: 5, gain: 0.4, eta: 0.9, trialsAttempted: 4, trialsPassed: 4,
  invocationGuide: 'Detail text must not leak into list summaries',
}));
function reader(calls, profile = scope) {
  return async (ns, action, args) => {
    calls.push({ namespace: ns, action, args });
    assert.equal(action, 'skills');
    assert.ok(args.limit <= 50);
    const rows = ns.profileId === profile && (!args.status || args.status === 'active') ? skills : [];
    const offset = (args.page - 1) * args.limit;
    const items = rows.slice(offset, offset + args.limit);
    return { status: 'ok', readOnly: true, page: args.page, limit: args.limit, total: rows.length, items,
      hasMore: offset + items.length < rows.length, nextCursor: null, note: 'fixture collection metadata' };
  };
}
async function serve(t, options) {
  const runtime = createSkillServer({ token, ...options });
  t.after(() => runtime.close());
  await new Promise(done => runtime.server.listen(0, '127.0.0.1', done));
  const url = 'http://127.0.0.1:' + runtime.server.address().port + '/v1/skills';
  const call = async (args = {}, profile = scope, action = 'list') => {
    const response = await fetch(url, { method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: profile, action, args }),
    });
    return { status: response.status, ...(await response.json()) };
  };
  return { ...runtime, call };
}

test('paged list forwards only the requested bounded page and retains the collection envelope', async t => {
  const calls = [];
  let opened = 0, modeled = 0;
  const { call } = await serve(t, {
    readDiagnostics: reader(calls),
    openEngine: async () => { opened++; throw Error('Unexpected bootstrap'); },
    modelQueue: { run() { modeled++; throw Error('Unexpected model call'); }, close() {} },
  });
  const third = await call({ page: 3, limit: 50, status: 'active' });
  assert.equal(third.status, 200);
  assert.deepEqual(calls, [{ namespace, action: 'skills', args: { page: 3, limit: 50, status: 'active' } }]);
  assert.deepEqual(third.result.items.map(item => item.id), skills.slice(100).map(item => item.id));
  assert.equal(third.result.page, 3); assert.equal(third.result.limit, 50);
  assert.equal(third.result.total, 125); assert.equal(third.result.hasMore, false);
  assert.equal(third.result.status, 'ok'); assert.equal(third.result.readOnly, true);
  assert.equal(third.result.nextCursor, null); assert.equal(third.result.note, 'fixture collection metadata');
  assert.equal(third.result.items[0].invocationGuide, skills[100].invocationGuide, 'paged items pass through the diagnostic collection unchanged');
  const pageOnly = (await call({ page: 2 })).result;
  assert.equal(pageOnly.limit, 20); assert.equal(pageOnly.items[0].id, 'skill021');
  const limitOnly = (await call({ limit: 50 })).result;
  assert.equal(limitOnly.page, 1); assert.equal(limitOnly.items.length, 50);
  const end = (await call({ page: 4, limit: 50 })).result;
  assert.deepEqual(end.items, []); assert.equal(end.total, 125); assert.equal(end.hasMore, false);
  const empty = (await call({ page: 1, limit: 20 }, other)).result;
  assert.equal(empty.total, 0); assert.deepEqual(empty.items, []); assert.equal(empty.hasMore, false);
  const statusEmpty = (await call({ page: 1, status: 'archived' })).result;
  assert.equal(statusEmpty.total, 0); assert.deepEqual(statusEmpty.items, []);
  assert.equal((await call({ page: Number.MAX_SAFE_INTEGER, limit: 1 })).status, 200, 'safe end offset is valid');
  calls.length = 0;
  const legacy = (await call()).result;
  assert.ok(Array.isArray(legacy)); assert.equal(legacy.length, 100);
  assert.ok(legacy.every(item => !('invocationGuide' in item)), 'legacy summaries remain unchanged');
  assert.deepEqual(calls.map(call => [call.args.page, call.args.limit]), [[1, 50], [2, 50]]);
  assert.equal(opened, 0); assert.equal(modeled, 0);
});

test('invalid skill page/limit/status fails before any reader or engine is opened', async t => {
  let reads = 0, opened = 0;
  const invalid = [[], { page: 0 }, { page: -1 }, { page: 1.5 }, { page: '1' }, { page: null }, { page: true },
    { page: [] }, { page: {} }, { page: Number.MAX_SAFE_INTEGER + 1 }, { page: Number.MAX_SAFE_INTEGER, limit: 50 },
    { limit: 0 }, { limit: -1 }, { limit: 1.5 }, { limit: '20' }, { limit: null }, { limit: true }, { limit: 51 },
    { status: '' }, { status: null }, { status: 'deleted' }];
  for (const withReader of [true, false]) {
    const { call } = await serve(t, {
      ...(withReader ? { readDiagnostics: async () => { reads++; throw Error('Bad input reached reader'); } } : {}),
      openEngine: async () => { opened++; throw Error('Bad input bootstrapped engine'); },
    });
    for (const args of invalid) {
      const result = await call(args);
      assert.equal(result.status, 400, JSON.stringify(args));
      assert.match(result.error, /Invalid/);
    }
  }
  assert.equal(reads, 0); assert.equal(opened, 0);
});

test('legacy core fallback stays capped and paged fallback refuses a core that ignores offsets', async t => {
  let listed = 0, counted = 0, opened = 0;
  const { call } = await serve(t, { openEngine: async () => {
    opened++;
    return {
      async listSkills(args) { listed++; assert.deepEqual(args, { namespace, status: 'active', limit: 100 }); return skills; },
      async countSkills() { counted++; throw Error('Must not count through a whole-DB core scan'); },
      async shutdown() {},
    };
  } });
  assert.equal((await call({ page: 3, limit: 50 })).status, 503);
  assert.equal(opened, 0, 'unsupported pagination must not bootstrap an engine');
  const legacy = await call({ status: 'active' });
  assert.equal(legacy.status, 200); assert.ok(Array.isArray(legacy.result)); assert.equal(legacy.result.length, 100);
  const paged = await call({ page: 3, limit: 50 });
  assert.equal(paged.status, 503);
  assert.match(paged.error, /pagination requires.*diagnostics provider/i);
  assert.equal(listed, 1); assert.equal(counted, 0);
});


const scratch = process.env.PI_SCRATCH_DIR;
const desktop = process.env.PI_DESKTOP_SOURCE;
test('trusted extension registers integer pagination schema and forwards paged and legacy list calls', {
  skip: (!scratch || !desktop) && 'Set PI_SCRATCH_DIR and PI_DESKTOP_SOURCE for trusted-extension integration',
}, async t => {
  const profile = await mkdtemp(join(scratch, 'memos-skill-pagination-'));
  const previous = process.env.PI_DESKTOP_DATA_DIR;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_DESKTOP_DATA_DIR;
    else process.env.PI_DESKTOP_DATA_DIR = previous;
    await rm(profile, { recursive: true, force: true });
  });
  process.env.PI_DESKTOP_DATA_DIR = profile;
  const calls = [];
  const expectedScope = createHash('sha256').update(JSON.stringify(['pagination-test', null])).digest('hex');
  let opened = 0;
  const { server } = await serve(t, {
    readDiagnostics: reader(calls, expectedScope), openEngine: async () => { opened++; throw Error('Unexpected bootstrap'); },
  });
  const dir = join(profile, 'plugins', 'data', 'local.memos');
  await mkdir(join(dir, 'skill-engine'), { recursive: true });
  await writeFile(join(dir, 'skill-engine', 'token'), token);
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ userId: 'pagination-test', projectIsolation: false,
    skillLearning: true, skillPort: server.address().port }));
  const runtimeModule = await import(pathToFileURL(join(desktop, 'packages/agent-runtime/dist/extensions/runner.js')).href);
  const errors = [];
  const host = {
    cwd: directory, sessionId: 'pagination-session', getModel: () => undefined,
    isIdle: () => true, abort() {}, hasPendingMessages: () => false,
    getContextUsage: () => undefined, getSystemPrompt: () => '',
    getActiveTools: () => [], getAllTools: () => [], setActiveTools() {},
    requestUi: async (_id, request) => ({ kind: request.kind, value: true }),
    publishCommands() {}, publishDiagnostics: items => errors.push(...items),
  };
  const entry = join(directory, 'skill-extension.ts');
  const runner = new runtimeModule.TrustedExtensionRunner({ bridge: host,
    specs: [{ id: entry, entry, label: 'MemOS', source: 'plugin', root: directory }] });
  t.after(() => runner.dispose());
  await runner.load();
  const tool = runner.getAgentTools().find(tool => tool.name === 'memos_skill');
  assert.ok(tool, JSON.stringify(errors));
  const schema = tool.parameters;
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.page.type, 'integer'); assert.equal(schema.properties.page.minimum, 1);
  assert.equal(schema.properties.page.maximum, Number.MAX_SAFE_INTEGER);
  assert.equal(schema.properties.limit.type, 'integer'); assert.equal(schema.properties.limit.minimum, 1);
  assert.equal(schema.properties.limit.maximum, 50);
  assert.deepEqual(schema.required, ['action']);
  assert.equal(schema.properties.skillId.maxLength, 180);
  assert.equal(schema.properties.reason.maxLength, 1000);
  assert.match(tool.description, /hasMore/); assert.match(tool.description, /legacy array/);
  const paged = JSON.parse((await tool.execute('paged-list', { action: 'list', page: 3, limit: 50, status: 'active' })).content[0].text);
  assert.equal(paged.page, 3); assert.equal(paged.limit, 50);
  assert.deepEqual(paged.items.map(item => item.id), skills.slice(100).map(item => item.id));
  assert.deepEqual(calls[0], { namespace: { agentKind: 'pi-desktop', profileId: expectedScope }, action: 'skills', args: { page: 3, limit: 50, status: 'active' } });
  const legacy = JSON.parse((await tool.execute('legacy-list', { action: 'list' })).content[0].text);
  assert.ok(Array.isArray(legacy)); assert.equal(legacy.length, 100);
  await assert.rejects(tool.execute('bad-limit', { action: 'list', limit: 51 }), /HTTP 400/);
  assert.equal(opened, 0);
});
