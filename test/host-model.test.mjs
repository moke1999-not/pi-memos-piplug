import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { createHostModelQueue, validModelRoute } from '../host-model-queue.mjs';
import { createSkillServer } from '../skill-engine.mjs';
import { prepareSkillStorage } from '../prepare-engine.mjs';
const { createHostRecovery } = createRequire(import.meta.url)('../host-recovery.cjs');

const entry = new URL('../host-model.cjs', import.meta.url);
const workerSource = await readFile(entry, 'utf8');
const require = createRequire(entry);
const route = (id = 'a') => ({ sessionId: 'session-' + id, turnId: 'turn-' + id, modelKey: 'account-' + id + '/vendor/model', observedAt: Date.now() });
const prompt = { messages: [{ role: 'system', content: 'system' }, { role: 'user', content: 'task' }] };
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };

async function workerFixture(t) {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-host-model-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const queue = createHostModelQueue();
  t.after(() => queue.close());
  const input = [];
  const delivered = [];
  const requests = [];
  const timers = new Map();
  const settings = { skillLearning: true, skillFollowModel: true };
  const state = { now: Date.now(), beforeNext: null, beforeCheck: null, failSettle: false, failComplete: false };
  let worker;
  const sandbox = { module: { exports: {} }, Date: { now: () => state.now },
    setTimeout(fn) { const id = Symbol(); timers.set(id, fn); return id; }, clearTimeout(id) { timers.delete(id); },
    require(name) {
      if (name !== './control.cjs') return require(name);
      return { async localCall(_pi, service, request) {
        assert.equal(service, 'models');
        requests.push(request);
        if (request.action === 'next') { await state.beforeNext?.(); return queue.take(); }
        if (request.action === 'check') { await state.beforeCheck?.(); return queue.check(request.id); }
        delivered.push(request);
        if (state.failSettle) throw new Error('private transport detail');
        return queue.settle(request);
      } };
    },
  };
  runInNewContext(workerSource, sandbox);
  const pi = {
    plugin: { getSettings: async () => settings, getDataPath: async () => dir },
    agent: { async complete(request) {
      input.push(request);
      if (state.failComplete) throw new Error('private credential/provider detail');
      return { modelKey: request.modelKey, text: 'controlled response', usage: { inputTokens: 3, outputTokens: 2 } };
    }, async reviewCompletion({ sessionId }) { return { protocolVersion: 1, revision: 'b'.repeat(64), sessionId, modelKey: 'account-a/vendor/model', providerName: 'Synthetic', endpoint: 'https://models.example.test/v1', expiresAt: Date.now() + 240000 }; } },
  };
  const recovery = createHostRecovery(pi);
  worker = sandbox.module.exports.createHostModelWorker(pi, recovery);
  worker.start();
  await new Promise(setImmediate);
  t.after(() => worker.stop());
  return { dir, queue, worker, settings, state, input, delivered, requests, timers, recovery,
    readRoute: sandbox.module.exports.readModelRoute };
}

test('host route validation rejects old, future and malformed identities', () => {
  assert.ok(validModelRoute(route()));
  for (const patch of [{ sessionId: '../escape' }, { modelKey: 'vendor-only' }, { modelKey: 'a/b\nsecret' },
    { observedAt: Date.now() - 86401000 }, { observedAt: Date.now() + 10000 }]) assert.ok(!validModelRoute({ ...route(), ...patch }));
});

test('queue binds concurrent and detached work to the originating account and session', async () => {
  const queue = createHostModelQueue();
  const first = route('one'); const second = route('two');
  const gate = deferred();
  const a = queue.run(first, async () => { await gate.promise; return queue.complete(prompt); });
  const b = queue.run(second, () => queue.complete(prompt));
  gate.resolve();
  await new Promise(setImmediate);
  const jobs = [queue.take(), queue.take()];
  assert.equal(queue.take(), null);
  assert.deepEqual(new Set(jobs.map((job) => job.route.modelKey)), new Set([first.modelKey, second.modelKey]));
  for (const job of jobs) {
    assert.equal(job.system, 'system');
    assert.deepEqual(job.messages, [{ role: 'user', content: 'task' }]);
    assert.equal(queue.settle({ id: job.id, modelKey: job.route.modelKey, text: job.route.sessionId }).accepted, true);
    assert.equal(queue.settle({ id: job.id, modelKey: job.route.modelKey, text: 'replay' }).accepted, false);
  }
  assert.equal((await a).text, first.sessionId);
  assert.equal((await b).text, second.sessionId);
  queue.close();
});

test('queue rejects missing routes, limits, wrong accounts, cancellation and stopped work', async () => {
  const queue = createHostModelQueue({ maxPending: 1 });
  await assert.rejects(queue.complete(prompt), /route unavailable/);
  await assert.rejects(queue.run(route(), () => queue.complete({ messages: [{ role: 'tool', content: 'unsupported' }] })), /Unsupported/);
  await assert.rejects(queue.run(route(), () => queue.complete({ messages: [{ role: 'system', content: 'x'.repeat(32769) }, { role: 'user', content: 'q' }] })), /limits/);
  const first = queue.run(route(), () => queue.complete(prompt));
  await assert.rejects(queue.run(route(), () => queue.complete(prompt)), /full/);
  const job = queue.take();
  queue.settle({ id: job.id, modelKey: 'other/account', text: 'wrong account' });
  await assert.rejects(first, /Invalid host model response/);
  const controller = new AbortController();
  const cancelled = queue.run(route(), () => queue.complete(prompt), controller.signal);
  const taken = queue.take(); controller.abort();
  await assert.rejects(cancelled, /cancelled/);
  assert.equal(queue.isPending(taken.id), false);
  const stopped = queue.run(route(), () => queue.complete(prompt)); queue.close();
  await assert.rejects(stopped, /stopped/);
  await assert.rejects(queue.run(route(), () => queue.complete(prompt)), /unavailable/);
});

test('timed-out and failed model requests are never redelivered and errors are sanitized', async () => {
  const queue = createHostModelQueue({ timeoutMs: 10 });
  const pending = queue.run(route(), () => queue.complete(prompt));
  const checked = assert.rejects(pending, /timed out/);
  const job = queue.take();
  await sleep(25); await checked;
  assert.equal(queue.take(), null);
  assert.equal(queue.settle({ id: job.id, modelKey: job.route.modelKey, text: 'late' }).accepted, false);
  const failure = queue.run(route(), () => queue.complete(prompt));
  const other = queue.take(); queue.settle({ id: other.id, error: 'private credential detail' });
  await assert.rejects(failure, (error) => !error.message.includes('private') && error.message.includes('completion failed'));
  queue.close();
});

test('worker records only exact host routes and completes without session history or credentials', async (t) => {
  const f = await workerFixture(t);
  const observed = route();
  await f.worker.record(observed);
  const saved = await f.readRoute(f.dir, observed.sessionId);
  assert.equal(saved.modelKey, observed.modelKey);
  const files = await readdir(join(f.dir, 'model-routes'));
  assert.equal(files.length, 1);
  assert.equal(files[0], createHash('sha256').update(observed.sessionId).digest('hex') + '.json');
  assert.deepEqual(Object.keys(JSON.parse(await readFile(join(f.dir, 'model-routes', files[0]), 'utf8'))).sort(), ['modelKey', 'observedAt', 'sessionId', 'turnId']);
  const result = f.queue.run(saved, () => f.queue.complete(prompt));
  await f.worker.pumpOnce();
  assert.equal((await result).text, 'controlled response');
  assert.equal(f.input.length, 1);
  assert.equal(f.input[0].modelKey, observed.modelKey);
  assert.equal(f.input[0].includeSessionContext, false);
  assert.deepEqual(Object.keys(f.input[0]).sort(), ['includeSessionContext', 'messages', 'modelKey', 'system']);
  f.state.now += 9000; await f.worker.pumpOnce();
  assert.equal(f.input.length, 1);
});

test('worker refuses unobserved routes and does not retry completion or settlement failures', async (t) => {
  for (const mode of ['unobserved', 'completion', 'settlement']) await t.test(mode, async (t) => {
    const f = await workerFixture(t);
    const observed = route();
    if (mode !== 'unobserved') await f.worker.record(observed);
    const saved = await f.readRoute(f.dir, observed.sessionId) ?? observed;
    f.state.failComplete = mode === 'completion'; f.state.failSettle = mode === 'settlement';
    const pending = f.queue.run(saved, () => f.queue.complete(prompt));
    const rejected = assert.rejects(pending, /completion failed|stopped/);
    if (mode === "settlement") await assert.rejects(f.worker.pumpOnce(), /transport/);
    else await f.worker.pumpOnce();
    f.state.now += 9000; await f.worker.pumpOnce();
    assert.equal(f.input.length, mode === 'unobserved' ? 0 : 1);
    assert.equal(f.delivered.length, 1);
    assert.doesNotMatch(JSON.stringify(f.delivered), /private|credential/);
    f.queue.close(); await rejected;
  });
});

test('worker stops pending paid requests on disable, stop, cancellation and route expiry', async (t) => {
  for (const mode of ["disable", "disable_late", "stop", "cancel", "expired"]) await t.test(mode, async (t) => {
    const f = await workerFixture(t);
    await f.worker.record(route());
    const saved = await f.readRoute(f.dir, 'session-a');
    const controller = new AbortController();
    const pending = f.queue.run(saved, () => f.queue.complete(prompt), controller.signal);
    const rejected = assert.rejects(pending, /cancelled|completion failed|stopped/);
    if (mode === 'expired') f.state.now += 86401000;
    else f.state.beforeNext = () => {
      if (mode === 'disable') f.settings.skillFollowModel = false;
      if (mode === 'stop') f.worker.stop();
      if (mode === 'cancel') controller.abort();
    };
    if (mode === "disable_late") f.state.beforeCheck = () => { f.settings.skillFollowModel = false; };
    await f.worker.pumpOnce();
    assert.equal(f.input.length, 0);
    f.queue.close(); await rejected;
  });
});

test('worker observes cooldown and leaves manual/disabled configurations untouched', async (t) => {
  const f = await workerFixture(t);
  f.settings.skillFollowModel = false;
  await f.worker.record(route()); await f.worker.pumpOnce();
  assert.equal(await f.readRoute(f.dir, 'session-a'), undefined);
  assert.equal(f.input.length, 0);
  f.settings.skillFollowModel = true;
  await f.worker.record(route());
  const saved = await f.readRoute(f.dir, 'session-a');
  const first = f.queue.run(saved, () => f.queue.complete(prompt)); await f.worker.pumpOnce(); await first;
  const second = f.queue.run(saved, () => f.queue.complete(prompt)); await f.worker.pumpOnce();
  assert.equal(f.input.length, 1);
  f.state.now += 8000; await f.worker.pumpOnce(); await second;
  assert.equal(f.input.length, 2);
});

test('model transport authenticates, rejects origins and mismatched manual/host modes', async () => {
  const queue = createHostModelQueue(); const token = 'f'.repeat(64); let opened = 0;
  const { server, close } = createSkillServer({ token, modelQueue: queue, openEngine: async () => { opened++; return { shutdown: async () => {}, listSkills: async () => [] }; } });
  try {
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    const url = 'http://127.0.0.1:' + server.address().port;
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token };
    const post = (path, body, custom = headers) => fetch(url + path, { method: 'POST', headers: custom, body: JSON.stringify(body) });
    for (const custom of [{ 'Content-Type': 'application/json' }, { ...headers, Origin: url }]) {
      const r = await post('/v1/models', { action: 'next' }, custom); assert.equal(r.status, 401); await r.body.cancel();
    }
    const r = await post('/v1/models', { action: 'next' }); assert.deepEqual(await r.json(), { result: null });
    const input = { scope: 'a'.repeat(64), action: 'list', args: {}, modelMode: 'manual' };
    const wrong = await post('/v1/skills', input); assert.equal(wrong.status, 409); await wrong.body.cancel();
    assert.equal(opened, 0);
    const right = await post('/v1/skills', { ...input, modelMode: 'host' }); assert.deepEqual(await right.json(), { result: [] });
    assert.equal(opened, 1);
  } finally { await close(); }
});

test('pinned preparation is idempotent and disables only host JSON retries', async () => {
  const root = process.env.MEMOS_TEST_ENGINE_ROOT;
  assert.ok(root, 'Provide the pinned real-engine fixture');
  await prepareSkillStorage(root, true); await prepareSkillStorage(root);
  const engineRequire = createRequire(join(root, 'package.json'));
  const memos = await import('node:url').then(({ pathToFileURL }) => import(pathToFileURL(engineRequire.resolve('@memtensor/memos-local-plugin')).href));
  let calls = 0;
  const provider = { name: 'host', async complete() { calls++; return { text: 'malformed JSON', durationMs: 1 }; } };
  const config = { ...memos.DEFAULT_CONFIG.llm, provider: 'host', model: 'controlled', maxRetries: 0, fallbackToHost: false };
  const host = memos.createLlmClientWithProvider(config, provider);
  await assert.rejects(host.completeJson('test', { op: 'controlled', schema: { type: 'object' }, malformedRetries: 3 }));
  assert.equal(calls, 1);
  const manual = memos.createLlmClientWithProvider({ ...config, provider: 'openai_compatible' }, provider);
  await assert.rejects(manual.completeJson('test', { op: 'controlled', schema: { type: 'object' }, malformedRetries: 1 }));
  assert.equal(calls, 3);
});

test("host callback records the exact model route without adding prompt text", async (t) => {
  const f = await workerFixture(t);
  await writeFile(join(f.dir, 'settings.json'), JSON.stringify(f.settings));
  const main = await readFile(new URL("../main.js", import.meta.url), "utf8");
  const mainRequire = createRequire(new URL("../main.js", import.meta.url));
  const services = [];
  const sandbox = { module: { exports: {} }, require: mainRequire, pi: {
    plugin: { getSettings: async () => f.settings, getDataPath: async () => f.dir },
    services: { register: async (service) => services.push(service), unregister: async () => {} },
    agent: { registerTool: async () => {}, unregisterTool: async () => {} },
  } };
  runInNewContext(main, sandbox);
  await sandbox.module.exports.onLoad();
  assert.equal(services[0].id, "host-model");
  const observed = route("callback");
  const result = await sandbox.module.exports.onModelContext(observed, {});
  assert.equal(result.text, "");
  assert.equal((await f.readRoute(f.dir, observed.sessionId)).modelKey, observed.modelKey);
  await sandbox.module.exports.onModelContext(route("aborted"), { signal: AbortSignal.abort() });
  assert.equal(await f.readRoute(f.dir, "session-aborted"), undefined);
  await sandbox.module.exports.onUnload();
});

test('recovery worker sends only within its approval and discards cancelled or stale results', async t => {
  for (const mode of ['success', 'unapproved', 'config-before', 'config-after', 'cancel-after']) await t.test(mode, async t => {
    const f = await workerFixture(t);
    let configCurrent = true;
    const snapshot = { episodeId: 'task', revision: 'c'.repeat(64), canRecover: true,
      connection: { mode: 'host', revision: 'd'.repeat(64), models: [] } };
    const reviewed = await f.recovery.review({ sessionId: 'session-a', scope: 'a'.repeat(64), snapshot, check: async () => {} });
    const controller = new AbortController();
    await f.recovery.run({ sessionId: 'session-a', scope: 'a'.repeat(64),
      args: { episodeId: 'task', recordRevision: snapshot.revision, connectionRevision: reviewed.connection.revision },
      signal: controller.signal, check: async () => {} }, async review => {
      const pending = f.queue.runReviewed(mode === 'unapproved' ? { ...review, reviewId: 'e'.repeat(64) } : review,
        () => f.queue.complete(prompt), controller.signal, () => configCurrent);
      const outcome = mode === 'success' ? pending : assert.rejects(pending, /completion failed|cancelled|connection changed/);
      let checks = 0;
      f.state.beforeCheck = () => {
        checks++;
        if (mode === 'config-before' || mode === 'config-after' && checks === 2) configCurrent = false;
        if (mode === 'cancel-after' && checks === 2) controller.abort();
      };
      await f.worker.pumpOnce();
      const result = await outcome;
      if (mode === 'success') {
        assert.equal(result.text, 'controlled response'); assert.equal(f.input[0].reviewId, 'b'.repeat(64));
        assert.equal(f.input[0].reviewRequestId, f.delivered[0].id);
      }
      assert.equal(f.input.length, ['unapproved', 'config-before'].includes(mode) ? 0 : 1);
      assert.equal(f.input[0]?.includeSessionContext ?? false, false);
      f.state.now += 9000; await f.worker.pumpOnce();
      assert.equal(f.input.length, ['unapproved', 'config-before'].includes(mode) ? 0 : 1);
    });
  });
});
