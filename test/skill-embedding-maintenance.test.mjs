import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createSkillEmbeddingMaintenance } from '../skill-embedding-maintenance.mjs';
import { createSkillServer } from '../skill-engine.mjs';

const scope = 'a'.repeat(64), other = 'b'.repeat(64), token = 'f'.repeat(64);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read, predicate) {
  const end = Date.now() + 3000;
  while (Date.now() < end) { const result = await read(); if (predicate(result)) return result; await pause(5); }
  throw new Error('Timed out waiting for maintenance state');
}

function fixture(t, options = {}) {
  let config = { provider: 'openai_compatible', endpoint: 'http://127.0.0.1:4321/v1', model: 'fixture', apiKey: 'never-return-secret' };
  let slots = 70, calls = 0, release, started;
  const began = Promise.withResolvers();
  const core = {
    async embeddingMaintenanceStats() { return { available: true, totalSlots: slots, needsRepair: 0, byKind: { trace: { totalSlots: slots, ready: slots, missing: 0, dimMismatch: 0 }, policy: { totalSlots: 0, ready: 0, missing: 0, dimMismatch: 0 }, world_model: { totalSlots: 0, ready: 0, missing: 0, dimMismatch: 0 }, skill: { totalSlots: 0, ready: 0, missing: 0, dimMismatch: 0 } } }; },
    async rebuildEmbeddings({ mode, limit, offset }) {
      calls++; started?.(); began.resolve(); if (release) await release;
      const count = Math.min(limit, Math.max(0, slots - offset));
      return { mode, processed: count, updated: count, failed: 0, nextOffset: offset + count, done: offset + count >= slots, statsBefore: {}, statsAfter: {} };
    },
  };
  const maintenance = createSkillEmbeddingMaintenance({ getCore: async id => { if (id !== scope) throw Object.assign(Error('scope unavailable'), { status: 409 }); return core; },
    getEmbedding: async () => config, batchSize: options.batchSize ?? 32 });
  t.after(() => maintenance.close());
  return { core, maintenance, began: began.promise, get calls() { return calls; }, set config(value) { config = value; }, set slots(value) { slots = value; }, block(fn) { release = fn; }, onStart(fn) { started = fn; }, revision: () => createHash('sha256').update(JSON.stringify(config)).digest('hex') };
}

test('skill embedding status discloses exact model identity but never its key', async t => {
  const f = fixture(t), result = await f.maintenance.inspect(scope);
  assert.equal(result.available, true); assert.equal(result.model.endpoint, 'http://127.0.0.1:4321/v1');
  assert.equal(result.model.model, 'fixture'); assert.equal(result.model.apiKeyConfigured, true);
  assert.doesNotMatch(JSON.stringify(result), /never-return-secret/);
  await assert.rejects(f.maintenance.inspect(other), { status: 409 });
});

test('maintenance requires explicit consent and current config revision, then rebuilds in bounded upstream batches', async t => {
  const f = fixture(t); const revision = f.revision();
  await assert.rejects(f.maintenance.start(scope, { mode: 'rebuild', expectedRevision: revision }), { status: 400 });
  await assert.rejects(f.maintenance.start(scope, { mode: 'rebuild', confirmed: true, expectedRevision: '0'.repeat(64) }), { status: 409 });
  const job = await f.maintenance.start(scope, { mode: 'rebuild', confirmed: true, expectedRevision: revision });
  assert.equal(job.scope, scope);
  const done = await until(async () => f.maintenance.status(scope, job.id), value => ['succeeded', 'failed'].includes(value.status));
  assert.equal(done.status, 'succeeded', JSON.stringify(done)); assert.equal(done.processed, 70); assert.equal(done.updated, 70); assert.equal(f.calls, 3);
  assert.throws(() => f.maintenance.status(other, job.id), { status: 404 });
});

test('maintenance serializes concurrent starts for a scope and rejects configuration changes during work', async t => {
  const f = fixture(t); let unblock;
  const gate = new Promise(resolve => { unblock = resolve; });
  const original = f.maintenance.inspect;
  let first = true;
  // Keep the first status probe in the start reservation window.
  const delayed = createSkillEmbeddingMaintenance({ getCore: async () => f.core, getEmbedding: async () => { if (first) { first = false; await gate; } return { provider: 'openai_compatible', endpoint: 'http://127.0.0.1:4321/v1', model: 'fixture' }; }, batchSize: 32 });
  const revision = createHash('sha256').update(JSON.stringify({ provider: 'openai_compatible', endpoint: 'http://127.0.0.1:4321/v1', model: 'fixture' })).digest('hex');
  const starting = delayed.start(scope, { mode: 'rebuild', confirmed: true, expectedRevision: revision });
  await assert.rejects(delayed.start(scope, { mode: 'repair', confirmed: true, expectedRevision: revision }), { status: 409 });
  unblock(); const job = await starting; await until(() => delayed.status(scope, job.id), v => ['succeeded', 'failed'].includes(v.status)); await delayed.close();
  assert.equal(typeof original, 'function');

  const second = fixture(t); let proceed; const wait = new Promise(resolve => { proceed = resolve; });
  second.block(wait);
  const started = await second.maintenance.start(scope, { mode: 'rebuild', confirmed: true, expectedRevision: second.revision() });
  await second.began;
  second.config = { provider: 'openai_compatible', endpoint: 'http://127.0.0.1:4321/v1', model: 'changed' };
  proceed();
  const failed = await until(() => second.maintenance.status(scope, started.id), v => ['succeeded', 'failed'].includes(v.status));
  assert.equal(failed.status, 'failed'); assert.equal(second.calls, 1, 'config change must prevent another batch');
});

test('cancellation takes effect after the in-flight batch without automatic replay', async t => {
  const f = fixture(t); let proceed; const wait = new Promise(resolve => { proceed = resolve; }); f.block(wait);
  const job = await f.maintenance.start(scope, { mode: 'rebuild', confirmed: true, expectedRevision: f.revision() });
  await f.began;
  const cancelled = f.maintenance.cancel(scope, job.id); assert.equal(cancelled.cancelRequested, true);
  assert.throws(() => f.maintenance.status(other, job.id), { status: 404 });
  proceed();
  const result = await until(() => f.maintenance.status(scope, job.id), v => ['cancelled', 'failed', 'succeeded'].includes(v.status));
  assert.equal(result.status, 'cancelled'); assert.equal(result.processed, 32); assert.equal(f.calls, 1);
});
test('HTTP maintenance endpoints require the existing authenticated skill protocol and explicit mutation consent', async t => {
  const f = fixture(t), calls = { rebuild: 0 };
  const core = { async onTurnStart() { return { query: { sessionId: 'session', episodeId: 'episode' }, injectedContext: '' }; },
    async embeddingMaintenanceStats() { return { available: true, totalSlots: 1, needsRepair: 0, byKind: {} }; },
    async rebuildEmbeddings({ offset }) { calls.rebuild++; return { processed: 1, updated: 1, failed: 0, nextOffset: offset + 1, done: true, statsAfter: { available: true, totalSlots: 1, needsRepair: 0, byKind: {} } }; },
    async shutdown() {} };
  const service = createSkillServer({ token, openEngine: async () => core, getEmbeddingConfig: async () => ({ provider: 'openai_compatible', endpoint: 'http://127.0.0.1:4321/v1', model: 'fixture' }) });
  t.after(() => service.close()); await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${service.server.address().port}/v1/skills`, headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const post = async body => { const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  const turn = await post({ scope, action: 'start', protocolVersion: 2, modelMode: 'manual', args: { sessionId: 'session', turnKey: 'turn', userText: 'controlled task' } });
  assert.equal(turn.status, 200);
  const call = async (action, args = {}, confirmed) => post({ scope, action, args, ...(confirmed === undefined ? {} : { confirmed }) });
  const status = await call('embedding_status'); assert.equal(status.status, 200); assert.equal(status.body.result.model.apiKeyConfigured, false);
  assert.doesNotMatch(JSON.stringify(status.body), /never-return-secret/);
  assert.equal((await call('embedding_start', { mode: 'rebuild', expectedRevision: status.body.result.revision })).status, 400);
  const started = await call('embedding_start', { mode: 'rebuild', expectedRevision: status.body.result.revision }, true); assert.equal(started.status, 200);
  const final = await until(async () => (await call('embedding_job', { jobId: started.body.result.id })).body.result, value => ['succeeded', 'failed'].includes(value.status));
  assert.equal(final.status, 'succeeded'); assert.equal(calls.rebuild, 1); assert.equal(f.calls, 0);
});
