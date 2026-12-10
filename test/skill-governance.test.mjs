import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { prepareSkillStorage } from '../prepare-engine.mjs';
import { createSkillServer } from '../skill-engine.mjs';
import { createHostModelQueue } from '../host-model-queue.mjs';
import { createSkillGovernance } from '../skill-governance-store.mjs';
import { createSkillEmbeddingMaintenance } from '../skill-embedding-maintenance.mjs';

const root = process.env.MEMOS_TEST_ENGINE_ROOT;
await prepareSkillStorage(root, true);
const requireEngine = createRequire(join(root, 'package.json'));
const memos = await import(pathToFileURL(requireEngine.resolve('@memtensor/memos-local-plugin')));
const scope = 'a'.repeat(64), other = 'b'.repeat(64), token = 'f'.repeat(64);
const namespace = { agentKind: 'pi-desktop', profileId: scope };
async function fixture(t) {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-governance-'));
  const home = memos.resolveHome('pi-desktop', dir);
  await mkdir(home.dataDir, { recursive: true });
  const db = memos.openDb({ filepath: home.dbFile, agent: 'pi-desktop' }); memos.runMigrations(db);
  const config = structuredClone(memos.DEFAULT_CONFIG);
  let embedding;
  const vector = new Float32Array([1, 0, 0]);
  const embedder = {
    provider: 'local', model: 'fixture', dimensions: 3,
    async embedOne() { return vector; },
    async embedMany(inputs) { await embedding?.(inputs); return inputs.map(() => vector); },
    async embedManySettled(inputs) { await embedding?.(inputs); return inputs.map(() => ({ ok: true, vector })); },
    stats: () => ({}), async close() {},
  };
  const llm = { provider: 'host', model: 'never-called', stats: () => ({}), async complete() { assert.fail('Governance must not call models'); }, async completeJson() { assert.fail('Governance must not call models'); }, async close() {} };
  const handle = memos.createPipeline({ agent: 'pi-desktop', home, config, db, repos: memos.makeRepos(db), namespace, embedder, llm, reflectLlm: llm, log: memos.rootLogger.child({ channel: 'governance-test' }) });
  const core = memos.createMemoryCore(handle, home, 'fixture', { namespace, autoRecovery: false }); await core.init();
  const now = Date.now();
  handle.repos.policies.insert({ id: 'policy-test', ownerAgentKind: 'pi-desktop', ownerProfileId: scope, ownerWorkspaceId: null, title: 'Original policy', trigger: 'trigger', procedure: 'original procedure', verification: 'verify', boundary: '', support: 3, gain: 0.5, status: 'active', sourceEpisodeIds: ['historical-episode'], sourceTraceIds: ['historical-trace'], inducedBy: 'fixture', decisionGuidance: { preference: [], antiPattern: [] }, vec: vector, createdAt: now, updatedAt: now });
  handle.repos.policies.insert({ ...handle.repos.policies.getById('policy-test'), id: 'policy-foreign', ownerProfileId: other });
  handle.repos.worldModel.insert({ id: 'world-test', ownerAgentKind: 'pi-desktop', ownerProfileId: scope, ownerWorkspaceId: null, title: 'Original world', body: 'original body', policyIds: ['policy-test'], vec: vector, createdAt: now, updatedAt: now, status: 'active' });
  const queue = createHostModelQueue();
  const service = createSkillServer({ token, modelQueue: queue, openEngine: async ns => { assert.equal(ns.profileId, scope); return core; } });
  await new Promise(done => service.server.listen(0, '127.0.0.1', done));
  t.after(async () => { await service.close(); await core.shutdown(); if (db.raw.open) db.close(); await rm(dir, { recursive: true, force: true }); });
  const call = async args => {
    const response = await fetch(`http://127.0.0.1:${service.server.address().port}/v1/skills`, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ scope, action: 'govern', modelMode: 'host', args }) });
    return { status: response.status, ...await response.json() };
  };
  const read = async (id = 'policy-test', kind = 'policy') => (await call({ kind, id, operation: 'read' })).result;
  return { handle, core, db, queue, call, read, pauseEmbedding: fn => { embedding = fn; } };
}

test('governance enforces confirmation, exact fields, revisions and scope without a host model route', async t => {
  const f = await fixture(t), before = await f.read();
  assert.match(before.revision, /^[a-f0-9]{64}$/); assert.equal(before.vectorReady, true);
  assert.equal((await f.call({ kind: 'policy', id: 'policy-foreign', operation: 'read' })).status, 404);
  const edit = { kind: 'policy', id: 'policy-test', operation: 'update', patch: { title: 'Edited policy', status: 'candidate' }, expectedRevision: before.revision, confirmed: true };
  for (const patch of [{ confirmed: false }, { expectedRevision: 'bad' }, { patch: { ownerProfileId: other } }, { patch: { status: 'deleted' } }, { patch: { title: '' } }, { patch: { procedure: 'x'.repeat(48001) } }, { extra: true }]) assert.equal((await f.call({ ...edit, ...patch })).status, 400);
  const result = await f.call(edit); assert.equal(result.status, 200, JSON.stringify(result));
  assert.equal(result.result.record.title, 'Edited policy'); assert.equal(result.result.record.status, 'candidate'); assert.equal(result.result.vectorReady, false);
  assert.notEqual(result.result.revision, before.revision);
  assert.equal((await f.call(edit)).status, 409);
  assert.equal(f.handle.repos.policies.getById('policy-foreign').title, 'Original policy');
  assert.deepEqual(f.handle.repos.policies.getById('policy-test').sourceEpisodeIds, ['historical-episode']);
  assert.equal(f.queue.take(), null);
});

test('body edits invalidate vectors and retained embedding retries atomically', async t => {
  const f = await fixture(t);
  f.handle.repos.embeddingRetryQueue.enqueue({ id: 'retry-world-test', targetKind: 'world_model', targetId: 'world-test', vectorField: 'vec', sourceText: 'original body', embedRole: 'document', now: Date.now(), maxAttempts: 3 });
  const old = await f.read('world-test', 'world_model');
  const result = await f.call({ kind: 'world_model', id: 'world-test', operation: 'update', patch: { body: 'corrected body', status: 'archived' }, expectedRevision: old.revision, confirmed: true });
  assert.equal(result.status, 200, JSON.stringify(result)); assert.equal(result.result.vectorReady, false); assert.equal(result.result.record.status, 'archived');
  const job = f.db.raw.prepare('SELECT * FROM embedding_retry_queue').get();
  assert.equal(job.status, 'failed'); assert.equal(job.source_text, 'original body'); assert.match(job.last_error, /Invalidated/);
  assert.deepEqual(f.handle.repos.worldModel.getById('world-test').policyIds, ['policy-test']);
  const again = await f.read();
  const saved = f.handle.repos.policies.updateContent;
  f.handle.repos.policies.updateContent = (...args) => { saved(...args); throw new Error('controlled failure after write'); };
  const failure = await f.call({ kind: 'policy', id: 'policy-test', operation: 'update', patch: { title: 'must roll back' }, expectedRevision: again.revision, confirmed: true });
  assert.equal(failure.status, 500); assert.equal((await f.read()).revision, again.revision);
});

test('a delayed upstream embedding rebuild cannot write vectors for edited content', { timeout: 10000 }, async t => {
  const f = await fixture(t), started = Promise.withResolvers(), release = Promise.withResolvers();
  f.pauseEmbedding(async () => { started.resolve(); await release.promise; });
  const rebuilding = f.core.rebuildEmbeddings({ mode: 'rebuild', limit: 100 });
  await Promise.race([
    started.promise,
    rebuilding.then(() => assert.fail('Rebuild completed without calling the embedder')),
  ]);
  const old = await f.read();
  try {
    assert.equal((await f.call({ kind: 'policy', id: 'policy-test', operation: 'update', patch: { procedure: 'new concurrent procedure' }, expectedRevision: old.revision, confirmed: true })).status, 200);
  } finally { release.resolve(); }
  const result = await rebuilding;
  assert.ok(result.failed >= 1); assert.equal(f.handle.repos.policies.getById('policy-test').vec, null);
  assert.equal(f.handle.repos.policies.getById('policy-test').procedure, 'new concurrent procedure');
});

test('share state is explicit local metadata and deletion retains related historical evidence', async t => {
  const f = await fixture(t), old = await f.read();
  const input = { kind: 'policy', id: 'policy-test', operation: 'share', share: { scope: 'hub', target: 'hub-reviewed' }, expectedRevision: old.revision, confirmed: true };
  assert.equal((await f.call({ ...input, share: { scope: 'hub' } })).status, 400);
  const shared = await f.call(input); assert.equal(shared.status, 200); assert.match(shared.result.sharing, /local_metadata_only/);
  assert.equal((await f.call({ kind: 'policy', id: 'policy-test', operation: 'delete', expectedRevision: shared.result.revision, confirmed: true })).status, 409);
  const cleared = await f.call({ ...input, share: { scope: null }, expectedRevision: shared.result.revision }); assert.equal(cleared.status, 200);
  const deleted = await f.call({ kind: 'policy', id: 'policy-test', operation: 'delete', expectedRevision: cleared.result.revision, confirmed: true }); assert.equal(deleted.status, 200); assert.equal(deleted.result.deleted, true);
  assert.equal(f.handle.repos.policies.getById('policy-test'), null);
  assert.deepEqual(f.handle.repos.worldModel.getById('world-test').policyIds, ['policy-test']);
  assert.equal((await f.read('world-test', 'world_model')).record.title, 'Original world');
});

test('standalone governance opens only existing scoped storage and never bootstraps learning', async t => {
  const f = await fixture(t);
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-govern-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, 'scopes', scope, 'data'); await mkdir(target, { recursive: true });
  await f.db.raw.backup(join(target, 'memos.db'));
  let loaded = 0, opened = 0;
  const governance = createSkillGovernance({ engineRoot: dir, loadEngine: async () => { loaded++; return memos; } });
  const service = createSkillServer({ token, governRecords: governance, openEngine: async () => { opened++; assert.fail('No learning core'); } });
  await new Promise(done => service.server.listen(0, '127.0.0.1', done)); t.after(() => service.close());
  const request = async (selectedScope, args) => { const response = await fetch(`http://127.0.0.1:${service.server.address().port}/v1/skills`, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ scope: selectedScope, action: 'govern', args }) }); return { status: response.status, ...await response.json() }; };
  assert.equal((await request(other, { kind: 'policy', id: 'policy-test', operation: 'read' })).status, 404); assert.equal(loaded, 0);
  const before = await request(scope, { kind: 'policy', id: 'policy-test', operation: 'read' }); assert.equal(before.status, 200);
  assert.equal((await request(scope, { kind: 'policy', id: 'policy-test', operation: 'update', patch: { title: 'standalone corrected' }, expectedRevision: before.result.revision, confirmed: true })).status, 200);
  assert.equal(opened, 0); assert.equal(loaded, 2);
});

test('editing a record invalidates an already claimed upstream retry without losing its original text', { timeout: 10000 }, async t => {
  const f = await fixture(t), started = Promise.withResolvers(), release = Promise.withResolvers();
  const { createEmbeddingRetryWorker } = await import(pathToFileURL(requireEngine.resolve('@memtensor/memos-local-plugin').replace(/index\.js$/, 'embedding/retry-worker.js')));
  f.handle.repos.embeddingRetryQueue.enqueue({ id: 'retry-claimed', targetKind: 'world_model', targetId: 'world-test', vectorField: 'vec', sourceText: 'original body', now: Date.now(), maxAttempts: 2 });
  const worker = createEmbeddingRetryWorker({ repos: f.handle.repos, log: memos.rootLogger, embedder: { async embedOne() { started.resolve(); await release.promise; return new Float32Array([0, 1, 0]); } } });
  worker.start(); await started.promise;
  const old = await f.read('world-test', 'world_model');
  try { assert.equal((await f.call({ kind: 'world_model', id: 'world-test', operation: 'update', patch: { body: 'changed while retry pending' }, expectedRevision: old.revision, confirmed: true })).status, 200); }
  finally { release.resolve(); await worker.flush(); worker.stop(); }
  assert.equal(f.handle.repos.worldModel.getById('world-test').vec, null);
  const retained = f.db.raw.prepare("SELECT status,source_text FROM embedding_retry_queue WHERE id='retry-claimed'").get();
  assert.equal(retained.status, 'failed'); assert.equal(retained.source_text, 'original body');
});
test('confirmed skill embedding repair sends and updates only the selected owner in real SQLite', async t => {
  const f = await fixture(t);
  const foreign = 'Excluded owner marker';
  const now = Date.now();
  f.db.raw.prepare('UPDATE policies SET vec=NULL,title=? WHERE id=?').run(foreign, 'policy-foreign');
  f.handle.repos.worldModel.insert({ ...f.handle.repos.worldModel.getById('world-test'), id: 'world-foreign', body: foreign, ownerProfileId: other, vec: null });
  const insertSkill = f.db.raw.prepare("INSERT INTO skills(id,owner_agent_kind,owner_profile_id,name,invocation_guide,created_at,updated_at,status) VALUES(?,?,?,?,?,?,?,'active')");
  const insertSession = f.db.raw.prepare('INSERT INTO sessions(id,agent,owner_agent_kind,owner_profile_id,started_at,last_seen_at) VALUES(?,?,?,?,?,?)');
  const insertEpisode = f.db.raw.prepare("INSERT INTO episodes(id,session_id,owner_agent_kind,owner_profile_id,started_at,status) VALUES(?,?,?,?,?,'closed')");
  const insertTrace = f.db.raw.prepare('INSERT INTO traces(id,episode_id,session_id,owner_agent_kind,owner_profile_id,ts,turn_id,user_text,agent_text) VALUES(?,?,?,?,?,?,?,?,?)');
  for (const [id, owner, text] of [['owned', scope, 'Verified inventory test'], ['other', other, foreign]]) {
    insertSkill.run(id + '-skill', 'pi-desktop', owner, text, 'Read the inventory first.', now, now);
    insertSession.run(id + '-session', 'pi-desktop', 'pi-desktop', owner, now, now);
    insertEpisode.run(id + '-episode', id + '-session', 'pi-desktop', owner, now);
    insertTrace.run(id + '-trace', id + '-episode', id + '-session', 'pi-desktop', owner, now, 1, text, 'Read back the inventory record.');
  }
  const inputs = [];
  f.pauseEmbedding(batch => inputs.push(...batch));
  f.db.raw.prepare('UPDATE policies SET vec=NULL WHERE id=?').run('policy-test');
  f.db.raw.prepare('UPDATE world_model SET vec=NULL WHERE id=?').run('world-test');
  const maintenance = createSkillEmbeddingMaintenance({ getCore: async scopeId => { assert.equal(scopeId, scope); return f.core; },
    getEmbedding: async () => ({ provider: 'fixture', model: 'three-dimensional', endpoint: 'local-only' }), batchSize: 1 });
  t.after(() => maintenance.close());
  const before = await maintenance.inspect(scope);
  assert.equal(before.stats.totalSlots, 5);
  assert.equal(before.stats.needsRepair, 5);
  assert.equal(inputs.length, 0);
  const job = await maintenance.start(scope, { mode: 'repair', confirmed: true, expectedRevision: before.revision });
  const deadline = Date.now() + 3000; let result;
  do { result = maintenance.status(scope, job.id); if (['succeeded', 'failed'].includes(result.status)) break; await new Promise(resolve => setTimeout(resolve, 5)); } while (Date.now() < deadline);
  assert.equal(result.status, 'succeeded', JSON.stringify(result));
  assert.equal(result.updated, 5);
  assert.equal(inputs.length, 5);
  assert.equal(inputs.some(item => JSON.stringify(item).includes(foreign)), false);
  assert.equal(f.db.raw.prepare("SELECT vec FROM policies WHERE id='policy-foreign'").get().vec, null);
  assert.equal(f.db.raw.prepare("SELECT vec FROM world_model WHERE id='world-foreign'").get().vec, null);
  assert.equal(f.db.raw.prepare("SELECT vec FROM skills WHERE id='other-skill'").get().vec, null);
  assert.deepEqual(f.db.raw.prepare("SELECT vec_summary,vec_action FROM traces WHERE id='other-trace'").get(), { vec_summary: null, vec_action: null });
  assert.equal((await f.core.embeddingMaintenanceStats()).needsRepair, 0);
  assert.deepEqual([...f.handle.repos.policies.getById('policy-test').vec], [1, 0, 0]);
  assert.deepEqual([...f.handle.repos.worldModel.getById('world-test').vec], [1, 0, 0]);
});
