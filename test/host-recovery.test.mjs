import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { createHostModelQueue } from '../host-model-queue.mjs';
import { createSkillServer } from '../skill-engine.mjs';
const require = createRequire(import.meta.url);
const { createHostRecovery } = require('../host-recovery.cjs');

function fixture() {
  let active = true, calls = 0;
  const host = { protocolVersion: 1, revision: 'b'.repeat(64), sessionId: 'session', modelKey: 'provider/model', providerName: 'Synthetic provider', endpoint: 'https://models.example.test/v1', expiresAt: Date.now() + 240000 };
  const pi = { agent: { async reviewCompletion(input) { calls++; assert.deepEqual(input, { sessionId: 'session' }); return { ...host }; } } };
  const bridge = createHostRecovery(pi);
  const snapshot = { episodeId: 'episode', revision: 'c'.repeat(64), canRecover: true,
    connection: { mode: 'host', revision: 'd'.repeat(64), models: [{ purpose: '文本嵌入', model: 'synthetic', endpoint: 'https://embed.example.test/embeddings' }] } };
  const check = async () => { if (!active) throw new Error('stale panel'); };
  const review = () => bridge.review({ sessionId: 'session', scope: 'a'.repeat(64), snapshot, check });
  const input = reviewed => ({ sessionId: 'session', scope: 'a'.repeat(64), args: { episodeId: 'episode', recordRevision: snapshot.revision, connectionRevision: reviewed.connection.revision }, signal: new AbortController().signal, check });
  return { pi, host, bridge, snapshot, review, input, calls: () => calls, disable: () => { active = false; } };
}

test('host recovery preview is optional, discloses recipients and never sends evidence', async () => {
  const f = fixture();
  const reviewed = await f.review();
  assert.equal(f.calls(), 1);
  assert.equal(reviewed.connection.models.length, 2);
  assert.equal(reviewed.connection.models[0].endpoint, f.host.endpoint);
  assert.equal(reviewed.connection.models[0].model, f.host.modelKey);
  assert.match(reviewed.connection.revision, /^[a-f0-9]{64}$/);
  assert.notEqual(reviewed.connection.revision, f.host.revision);
  assert.notEqual(reviewed.connection.revision, f.snapshot.connection.revision);
  assert.equal(reviewed.connection.expiresAt, f.host.expiresAt);
  delete f.pi.agent.reviewCompletion;
  assert.equal((await f.review()).connection, null);
});

test('recovery preview fails closed for unavailable, unsafe or stale host metadata', async () => {
  for (const patch of [{ protocolVersion: 0 }, { sessionId: 'another' }, { revision: 'model-key-is-not-revision' },
    { endpoint: 'http://outside.example.test/v1' }, { endpoint: 'https://secret@models.example.test/v1' },
    { endpoint: 'https://models.example.test/v1?key=private' }, { expiresAt: Date.now() - 1 }]) {
    const f = fixture(); Object.assign(f.host, patch);
    assert.equal((await f.review()).connection, null);
  }
  const f = fixture(); f.disable();
  await assert.rejects(f.review(), /stale panel/);
  assert.equal(f.calls(), 0);
});

test('reviewed recovery is bound to scope, session, task and evidence, and is single use', async () => {
  for (const field of ['scope', 'sessionId', 'episodeId', 'recordRevision']) {
    const f = fixture(), reviewed = await f.review(), input = f.input(reviewed);
    if (field in input) input[field] = 'other'; else input.args[field] = 'other';
    await assert.rejects(f.bridge.run(input, () => assert.fail('executed wrong review')), /重新审阅/);
  }
  const f = fixture(), reviewed = await f.review(), input = f.input(reviewed);
  let route;
  const result = await f.bridge.run(input, async (recoveryReview, revision) => {
    route = recoveryReview;
    assert.equal(revision, f.snapshot.connection.revision);
    assert.equal((await f.bridge.authorize(route)).reviewId, f.host.revision);
    await assert.rejects(f.bridge.authorize({ ...route, scope: 'e'.repeat(64) }), /恢复授权/);
    return 'completed';
  });
  assert.equal(result, 'completed');
  await assert.rejects(f.bridge.authorize(route), /恢复授权/);
  await assert.rejects(f.bridge.run(input, () => assert.fail('replayed')), /重新审阅/);
});

test('cancellation, stale panel and unload revoke active recovery model authorization', async () => {
  for (const mode of ['cancel', 'stale', 'unload']) {
    const f = fixture(), reviewed = await f.review(), input = f.input(reviewed), controller = new AbortController();
    input.signal = controller.signal;
    await f.bridge.run(input, async route => {
      await f.bridge.authorize(route);
      if (mode === 'cancel') controller.abort();
      if (mode === 'stale') f.disable();
      if (mode === 'unload') f.bridge.clear();
      await assert.rejects(f.bridge.authorize(route));
    });
  }
});

test('reviewed queue uses its own authorization, preserves one delivery and rejects late results', async () => {
  const queue = createHostModelQueue();
  const route = { sessionId: 'session', scope: 'a'.repeat(64), modelKey: 'provider/model', reviewId: 'b'.repeat(64), expiresAt: Date.now() + 20000 };
  const controller = new AbortController();
  const pending = queue.runReviewed(route, () => queue.complete({ messages: [{ role: 'user', content: 'synthetic evidence' }] }), controller.signal);
  const job = queue.take();
  assert.deepEqual(job.recoveryReview, route);
  assert.equal(job.route, undefined);
  assert.equal(queue.take(), null);
  assert.equal(queue.settle({ id: job.id, modelKey: route.modelKey, text: 'synthetic score' }).accepted, true);
  assert.equal((await pending).text, 'synthetic score');
  const cancelled = queue.runReviewed(route, () => queue.complete({ messages: [{ role: 'user', content: 'cancelled evidence' }] }), controller.signal);
  const rejected = assert.rejects(cancelled, /cancelled/);
  const late = queue.take(); controller.abort(); await rejected;
  assert.equal(queue.settle({ id: late.id, modelKey: route.modelKey, text: 'late score' }).accepted, false);
  assert.throws(() => queue.runReviewed({ ...route, expiresAt: Date.now() - 1 }, () => {}), /review/);
  queue.close();
});

test('HTTP recovery requires confirmation, matching scope and a live reviewed connection before scoring', { timeout: 10000 }, async t => {
  const scope = 'a'.repeat(64), token = 'f'.repeat(64), queue = createHostModelQueue();
  const connection = { mode: 'host', revision: 'c'.repeat(64), models: [] };
  let attempts = 0, configCurrent = true;
  const core = { async shutdown() {}, episodeRecovery: {
    review: () => ({ episodeId: 'task', revision: 'd'.repeat(64), canRecover: true }),
    async recover(_id, expected, _signal) {
      assert.equal(expected, 'd'.repeat(64)); attempts++;
      const result = await queue.complete({ messages: [{ role: 'user', content: 'synthetic evidence' }] });
      return { lastAttempt: { status: 'scored' }, synthetic: result.text };
    },
  } };
  const service = createSkillServer({ token, modelQueue: queue, existingScope: async () => true,
    openEngine: async () => core, recoveryConnection: async () => configCurrent ? connection : null });
  await new Promise(done => service.server.listen(0, '127.0.0.1', done));
  t.after(() => service.close());
  const post = async (path, input) => {
    const response = await fetch(`http://127.0.0.1:${service.server.address().port}/v1/${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify(input),
    });
    return { status: response.status, ...await response.json() };
  };
  const args = { episodeId: 'task', recordRevision: 'd'.repeat(64), connectionRevision: connection.revision };
  const review = { sessionId: 'session', scope, reviewId: 'e'.repeat(64), modelKey: 'synthetic/model', expiresAt: Date.now() + 20000 };
  const input = { scope, action: 'recovery_run', modelMode: 'host', args, confirmed: true, recoveryReview: review };
  assert.equal((await post('skills', { scope, action: 'recovery_review', args: { episodeId: 'task' }, modelMode: 'host' })).result.connection.mode, 'host');
  for (const patch of [{ confirmed: false }, { recoveryReview: undefined }, { modelMode: 'manual' },
    { recoveryReview: { ...review, scope: 'b'.repeat(64) } }, { recoveryReview: { ...review, expiresAt: Date.now() - 1 } }]) {
    assert.ok([400, 409].includes((await post('skills', { ...input, ...patch })).status));
  }
  assert.equal(attempts, 0); assert.equal(queue.take(), null);
  const pending = post('skills', input);
  let job;
  for (let i = 0; i < 100 && !job; i++) {
    job = (await post('models', { action: 'next' })).result;
    if (!job) await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(job.recoveryReview.reviewId, review.reviewId);
  assert.equal((await post('models', { action: 'check', id: job.id })).result.pending, true);
  configCurrent = false;
  assert.equal((await post('models', { action: 'check', id: job.id })).result.pending, false);
  configCurrent = true;
  assert.equal((await post('models', { action: 'settle', id: job.id, modelKey: review.modelKey, text: 'score' })).result.accepted, false);
  const result = await pending;
  assert.equal(result.status, 500);
  assert.equal(attempts, 1);
});
