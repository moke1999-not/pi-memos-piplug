import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const entry = new URL('../main.js', import.meta.url);
const source = await readFile(entry, 'utf8');
const require = createRequire(entry);
const { readModelRoute } = require('./host-model.cjs');

async function fixture(t, delay = 90) {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-model-context-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const settings = { skillLearning: true, skillFollowModel: true, ordinaryRecall: false };
  const reads = { settings: 0, path: 0 };
  const sandbox = { module: { exports: {} }, require, pi: { plugin: {
    async getSettings() { reads.settings++; await sleep(delay); return { ...settings }; },
    async getDataPath() { reads.path++; await sleep(delay); return dir; },
  } } };
  runInNewContext(source, sandbox);
  return { dir, settings, reads, plugin: sandbox.module.exports };
}

const route = suffix => ({ sessionId: 'cold-' + suffix, turnId: 'turn-' + suffix, modelKey: 'local/offline-fixture' });

test('cold first model callback uses one fresh configuration read within the unchanged 250ms host budget', async t => {
  const f = await fixture(t);
  const input = route('first');
  const signal = AbortSignal.timeout(250);
  const started = performance.now();
  const result = await f.plugin.onModelContext(input, { signal });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 250, `callback took ${elapsed.toFixed(1)}ms`);
  t.diagnostic(`cold callback: ${elapsed.toFixed(1)}ms; host budget: 250ms`);
  assert.equal(signal.aborted, false, 'callback exceeded the real host model-context budget');
  assert.equal(result.text, '');
  assert.deepEqual(f.reads, { settings: 1, path: 1 });
  const saved = await readModelRoute(f.dir, input.sessionId);
  assert.equal(saved?.turnId, input.turnId);
  assert.equal(saved?.modelKey, input.modelKey);
});

test('a cancelled cold configuration read cannot persist a model route or leak temporary files', async t => {
  const f = await fixture(t);
  const input = route('cancelled');
  const signal = AbortSignal.timeout(25);
  assert.equal((await f.plugin.onModelContext(input, { signal })).text, '');
  assert.equal(await readModelRoute(f.dir, input.sessionId), undefined);
  assert.deepEqual(await readdir(f.dir), []);
});

test('configuration is refreshed on every turn, with no route on opt-out or an already aborted call', async t => {
  const f = await fixture(t, 0);
  await f.plugin.onModelContext(route('enabled'), {});
  assert.ok(await readModelRoute(f.dir, 'cold-enabled'));
  f.settings.skillFollowModel = false;
  await f.plugin.onModelContext(route('disabled'), {});
  assert.equal(await readModelRoute(f.dir, 'cold-disabled'), undefined);
  const before = { ...f.reads };
  await f.plugin.onModelContext(route('aborted'), { signal: AbortSignal.abort() });
  assert.deepEqual(f.reads, before);
  assert.equal(await readModelRoute(f.dir, 'cold-aborted'), undefined);
});

test('opting out while cold reads are pending prevents route publication', async t => {
  const f = await fixture(t);
  const pending = f.plugin.onModelContext(route('opt-out'), {});
  await sleep(20);
  f.settings.skillFollowModel = false;
  assert.equal((await pending).text, '');
  assert.equal(await readModelRoute(f.dir, 'cold-opt-out'), undefined);
});

test('a failed host settings read returns no context and publishes no route', async t => {
  const f = await fixture(t, 0);
  Object.defineProperty(f.settings, 'ordinaryRecall', { enumerable: true, get() { throw new Error('private host failure'); } });
  const result = await f.plugin.onModelContext(route('read-failed'), {});
  assert.equal(result.text, '');
  assert.equal(await readModelRoute(f.dir, 'cold-read-failed'), undefined);
  assert.deepEqual(await readdir(f.dir), []);
});

test('loaded first callback reads current disk settings without any callback host IPC', async t => {
  const f = await fixture(t, 0);
  await writeFile(join(f.dir, 'settings.json'), JSON.stringify(f.settings));
  const state = { calls: 0 };
  const pi = {
    plugin: { getSettings: async () => { state.calls++; return { ...f.settings }; },
      getDataPath: async () => { state.calls++; return f.dir; } },
    agent: { registerTool: async () => {}, unregisterTool: async () => {} },
  };
  const sandbox = { module: { exports: {} }, require(name) {
    if (name === './scheduled-backup.cjs') return { ...require(name), createBackupScheduler: () => ({ start() {}, stop() {} }) };
    return require(name);
  }, pi };
  runInNewContext(source, sandbox);
  const plugin = sandbox.module.exports;
  await plugin.onLoad();
  t.after(() => plugin.onUnload());
  const before = state.calls;
  pi.plugin.getSettings = pi.plugin.getDataPath = async () => { state.calls++; throw new Error('cold callback cannot wait on host IPC'); };
  assert.equal((await plugin.onModelContext(route('loaded'), { signal: AbortSignal.timeout(250) })).text, '');
  assert.equal((await readModelRoute(f.dir, 'cold-loaded'))?.modelKey, 'local/offline-fixture');
  await writeFile(join(f.dir, 'settings.json'), JSON.stringify({ ...f.settings, skillFollowModel: false }));
  await plugin.onModelContext(route('disk-disabled'), {});
  assert.equal(await readModelRoute(f.dir, 'cold-disk-disabled'), undefined);
  for (const [index, malformed] of ['{broken', '[]', 'null'].entries()) {
    await writeFile(join(f.dir, 'settings.json'), malformed);
    await plugin.onModelContext(route('invalid-' + index), {});
    assert.equal(await readModelRoute(f.dir, 'cold-invalid-' + index), undefined);
  }
  await rm(join(f.dir, 'settings.json'));
  await plugin.onModelContext(route('missing-settings'), {});
  assert.equal(await readModelRoute(f.dir, 'cold-missing-settings'), undefined);
  assert.equal(state.calls, before, 'model callback must make no host IPC calls');
});
