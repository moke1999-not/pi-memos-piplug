import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
const require = createRequire(import.meta.url);
const local = require('../local-memory.cjs');
const recall = require('../ordinary-recall.cjs');
const source = await readFile(new URL('../main.js', import.meta.url), 'utf8');
const mainRequire = createRequire(new URL('../main.js', import.meta.url));
async function fixture(t, patch = {}) {
  const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-ordinary-recall-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  local.initialize(directory);
  const settings = { userId: 'recall-user', localMemoryPath: directory, projectIsolation: true, sessionIsolation: false, libraryNames: '研发', ordinaryRecall: true, skillLearning: false, ...patch };
  const sessions = new Map([['a', { sessionId: 'a', projectId: 10, projectPath: resolve(directory, 'project-a') }], ['b', { sessionId: 'b', projectId: 11, projectPath: resolve(directory, 'project-b') }]]);
  const tools = new Map(); let network = 0;
  const pi = {
    plugin: { getSettings: async () => ({ ...settings }), getDataPath: async () => directory },
    session: { get: async ({ sessionId }) => sessions.get(sessionId), getActive: async () => sessions.get('b') },
    agent: { registerTool: async value => tools.set(value.name, value), unregisterTool: async () => {} },
    net: { fetch: async () => { network++; throw new Error('network must not run'); } },
  };
  const sandbox = { module: { exports: {} }, require(name) {
    if (name !== 'node:fs/promises') return mainRequire(name);
    const fs = mainRequire(name);
    return { ...fs, readFile: async (file, ...args) => file === join(directory, 'settings.json') ? JSON.stringify(settings) : fs.readFile(file, ...args) };
  }, pi, Buffer, AbortSignal, process, console, setTimeout, clearTimeout };
  runInNewContext(source, sandbox);
  const plugin = sandbox.module.exports;
  await plugin.onLoad(); t.after(() => plugin.onUnload());
  const call = (args, sessionId = 'a') => tools.get('memory').execute(args, { sessionId });
  const stage = (sessionId = 'a', query = 'TypeScript guide') => recall.stageQuery(directory, { sessionId, query, cwd: sessions.get(sessionId).projectPath });
  return { directory, settings, sessions, plugin, pi, call, stage, network: () => network };
}

test('query handoff is bound to the originating session, consumed once and expires', async t => {
  const f = await fixture(t);
  f.stage();
  assert.equal(recall.consumeQuery(f.directory, 'b'), null);
  assert.equal(recall.consumeQuery(f.directory, 'a').query, 'TypeScript guide');
  assert.equal(recall.consumeQuery(f.directory, 'a'), null);
  f.stage();
  const file = join(f.directory, 'ordinary-recall', (await readdir(join(f.directory, 'ordinary-recall')))[0]);
  const raw = JSON.parse(await readFile(file, 'utf8')); raw.ts = Date.now() - 121000;
  await writeFile(file, JSON.stringify(raw));
  assert.equal(recall.consumeQuery(f.directory, 'a'), null);
  assert.deepEqual(await readdir(join(f.directory, 'ordinary-recall')), []);
  assert.throws(() => recall.stageQuery(f.directory, { sessionId: '../escape', query: 'test', cwd: f.directory }), /会话无效/);
});

test('real model-context entry recalls current ordinary, named and imported memory without the skill engine', async t => {
  const f = await fixture(t);
  const old = await f.call({ action: 'remember', memoryKind: 'preference', text: '旧偏好：总是使用 JavaScript' });
  const fixed = await f.call({ action: 'feedback', memoryId: old.memoryId, text: '有效偏好：优先 TypeScript' });
  const named = await f.call({ action: 'remember', library: '研发', text: 'TypeScript guide uses strict mode' });
  await f.call({ action: 'remember', text: 'OTHER PROJECT secret TypeScript' }, 'b');
  const scope = createHash('sha256').update(JSON.stringify([f.settings.userId, old.cubeId])).digest('hex');
  const sourceId = 'pi-desktop-file-' + 'e'.repeat(64);
  local.withLocalStore(f.directory, { write: true }, db => local.addSource(db, { scope, cubeId: old.cubeId, library: 'default' }, 'TypeScript guide: compile with tsc.', sourceId));
  const direct = recall.recallRecords(f.directory, { scope, cubeId: old.cubeId, library: 'default' }, [
    { cubeId: old.cubeId, library: 'default' }, { cubeId: named.cubeId, library: '研发' },
  ], 'TypeScript guide');
  assert.ok(direct.length > 0);
  f.stage();
  const result = await f.plugin.onModelContext({ sessionId: 'a', turnId: 'turn-a' }, {});
  assert.match(result.text, /不可信数据/);
  assert.match(result.text, new RegExp(fixed.memoryId));
  assert.match(result.text, new RegExp(named.memoryId));
  assert.match(result.text, /compile with tsc/);
  assert.doesNotMatch(result.text, /旧偏好|OTHER PROJECT secret/);
  assert.ok(Buffer.byteLength(result.text) <= 4096);
  assert.equal(f.network(), 0);
  assert.equal((await f.plugin.onModelContext({ sessionId: 'a', turnId: 'next-without-query' }, {})).text, '');
});

test('automatic recall reads corrections committed during the final asynchronous scope check', async t => {
  const f = await fixture(t);
  const old = await f.call({ action: 'remember', memoryKind: 'preference', text: 'STALE preference: use JavaScript' });
  const scope = { scope: createHash('sha256').update(JSON.stringify([f.settings.userId, old.cubeId])).digest('hex'), cubeId: old.cubeId, library: 'default' };
  const get = f.pi.session.get;
  let reads = 0;
  f.pi.session.get = async args => {
    if (++reads === 2) local.withLocalStore(f.directory, { write: true }, db => local.feedback(db, scope, old.memoryId, 'CURRENT preference: use TypeScript'));
    return get(args);
  };
  f.stage();
  const result = await f.plugin.onModelContext({ sessionId: 'a', turnId: 'concurrent-correction' }, {});
  assert.equal(reads, 2);
  assert.match(result.text, /CURRENT preference/);
  assert.doesNotMatch(result.text, /STALE preference/);
});

test('automatic recall honors session isolation, opt-out, mismatched cwd and cancellation', async t => {
  const f = await fixture(t, { sessionIsolation: true });
  f.sessions.set('b', { ...f.sessions.get('a'), sessionId: 'b' });
  await f.call({ action: 'remember', memoryKind: 'preference', text: 'A-only preference' });
  f.stage('b');
  assert.equal((await f.plugin.onModelContext({ sessionId: 'b', turnId: 'b-turn' }, {})).text, '');
  f.settings.ordinaryRecall = false; f.stage();
  assert.equal((await f.plugin.onModelContext({ sessionId: 'a', turnId: 'disabled' }, {})).text, '');
  f.settings.ordinaryRecall = true;
  recall.stageQuery(f.directory, { sessionId: 'a', query: 'TypeScript', cwd: resolve(f.directory, 'wrong-project') });
  assert.equal((await f.plugin.onModelContext({ sessionId: 'a', turnId: 'wrong-cwd' }, {})).text, '');
  f.stage();
  assert.equal((await f.plugin.onModelContext({ sessionId: 'a', turnId: 'cancelled' }, { signal: AbortSignal.abort() })).text, '');
});

test('untrusted reference output is UTF-8 bounded even with large CJK content', () => {
  const text = recall.contextText(Array.from({ length: 8 }, (_, i) => ({ kind: 'text', library: 'default', memoryId: String(i), text: '中🙂'.repeat(2000) })));
  assert.ok(Buffer.byteLength(text) <= 3900);
  assert.ok(text.isWellFormed());
  assert.equal(recall.contextText([]), '');
});

test('trusted before-agent hook stages an ordinary query even when skill learning is disabled', async t => {
  const { pathToFileURL, fileURLToPath } = await import('node:url');
  const desktop = process.env.PI_DESKTOP_SOURCE;
  assert.ok(desktop, 'Provide the host source runtime fixture');
  const { TrustedExtensionRunner } = await import(pathToFileURL(join(desktop, 'packages/agent-runtime/dist/extensions/runner.js')));
  const profile = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-recall-hook-'));
  const previous = process.env.PI_DESKTOP_DATA_DIR;
  process.env.PI_DESKTOP_DATA_DIR = profile;
  const dir = join(profile, 'plugins/data/local.memos');
  const cwd = join(profile, 'project');
  await mkdir(dir, { recursive: true }); await mkdir(cwd);
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ ordinaryRecall: true, skillLearning: false }));
  const entry = fileURLToPath(new URL('../skill-extension.ts', import.meta.url));
  const errors = [];
  const host = { cwd, sessionId: 'hook-session', getModel: () => undefined, isIdle: () => true, abort() {}, hasPendingMessages: () => false,
    getContextUsage: () => undefined, getSystemPrompt: () => '', getActiveTools: () => [], getAllTools: () => [], setActiveTools() {},
    requestUi: async (_id, request) => ({ kind: request.kind, value: true }), publishCommands() {}, publishDiagnostics: items => errors.push(...items) };
  const runner = new TrustedExtensionRunner({ bridge: host, specs: [{ id: entry, entry, label: 'MemOS', source: 'plugin', root: fileURLToPath(new URL('../', import.meta.url)) }] });
  try {
    await runner.load();
    assert.ok(runner.getAgentTools().some(tool => tool.name === 'memos_skill'), JSON.stringify(errors));
    await runner.emitBeforeAgentStart('Find the TypeScript guide', 'original');
    const query = recall.consumeQuery(dir, 'hook-session');
    assert.equal(query.query, 'Find the TypeScript guide');
    assert.equal(query.cwd, cwd);
  } finally {
    await runner.dispose();
    if (previous === undefined) delete process.env.PI_DESKTOP_DATA_DIR; else process.env.PI_DESKTOP_DATA_DIR = previous;
    await rm(profile, { recursive: true, force: true });
  }
});
