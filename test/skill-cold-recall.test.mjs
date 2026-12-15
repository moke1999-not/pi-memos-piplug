import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createSkillRecall } from '../skill-recall.mjs';
import { createSkillServer } from '../skill-engine.mjs';
import { createSkillDiagnostics } from '../skill-diagnostics.mjs';
import { createHostModelQueue } from '../host-model-queue.mjs';

const requireEngine = createRequire(join(process.env.MEMOS_TEST_ENGINE_ROOT, 'package.json'));
const memos = await import(pathToFileURL(requireEngine.resolve('@memtensor/memos-local-plugin')));
const scope = 'a'.repeat(64), other = 'b'.repeat(64), token = 'f'.repeat(64);
const namespace = { agentKind: 'pi-desktop', profileId: scope };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
async function databaseFiles(data) {
  const files = await readdir(data);
  return Promise.all(files.sort().map(async name => ({
    name, digest: digest(await readFile(join(data, name))), mtime: (await stat(join(data, name))).mtimeMs,
  })));
}
async function fixture(t, { wal = false } = {}) {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-cold-recall-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const data = join(dir, 'scopes', scope, 'data'); await mkdir(data, { recursive: true });
  const file = join(data, 'memos.db');
  const db = memos.openDb({ filepath: file, agent: 'pi-desktop', wal }); memos.runMigrations(db);
  const now = Date.now(), vector = Buffer.from(new Float32Array([1, 0, 0]).buffer);
  const insert = db.raw.prepare(`INSERT INTO skills (id, owner_agent_kind, owner_profile_id, name, status, invocation_guide, procedure_json, eta, support, gain, vec, created_at, updated_at, version)
    VALUES (?, 'pi-desktop', ?, ?, ?, ?, ?, 0.9, 4, 0.7, ?, ?, ?, 1)`);
  insert.run('sk_local', scope, 'Citrus reference', 'active', 'Store citrus fruit in a cool place.\n\nPrivate full procedure must stay out of automatic recall', JSON.stringify({ summary: 'Store citrus fruit in a cool place.' }), vector, now, now);
  insert.run('sk_foreign', other, 'Citrus private owner', 'active', 'Foreign private guide', '{}', vector, now, now);
  insert.run('sk_archived', scope, 'Citrus archived', 'archived', 'Archived guide', '{}', vector, now, now);
  db.close();
  const requests = []; let behavior = 'ok', revision = '1';
  const remote = createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    requests.push({ url: req.url, body: JSON.parse(text) });
    if (behavior === 'changed') revision = '2';
    if (behavior === 'redirect') { res.writeHead(307, { Location: '/unexpected' }).end(); return; }
    if (behavior === 'failed') { res.writeHead(503).end(); return; }
    if (behavior === 'wait') return;
    if (behavior === 'invalid') { res.writeHead(200).end(JSON.stringify({ data: [{ embedding: ['invalid'] }] })); return; }
    if (behavior === 'slow') {
      await new Promise(done => setTimeout(done, 1000));
      if (res.destroyed) return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }] }));
  });
  await new Promise(done => remote.listen(0, '127.0.0.1', done));
  t.after(async () => { remote.closeAllConnections(); await new Promise(done => remote.close(done)); });
  const config = structuredClone(memos.DEFAULT_CONFIG);
  config.algorithm.lightweightMemory.enabled = false;
  Object.assign(config.embedding, { provider: 'openai_compatible', model: 'synthetic-query', endpoint: `http://127.0.0.1:${remote.address().port}/v1`, apiKey: 'synthetic', dimensions: 3, maxRetries: 0 });
  const recall = createSkillRecall({ engineRoot: dir, loadEngine: async () => memos, getConfig: async () => ({ config, revision }) });
  const queue = createHostModelQueue();
  const service = createSkillServer({ token, modelQueue: queue, readRecall: recall, readDiagnostics: createSkillDiagnostics({ engineRoot: dir }),
    openEngine: async () => assert.fail('Cold recall must not initialize a learning core') });
  await new Promise(done => service.server.listen(0, '127.0.0.1', done)); t.after(() => service.close());
  const call = async (query, selected = scope, action = 'start') => {
    const response = await fetch(`http://127.0.0.1:${service.server.address().port}/v1/skills`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ protocolVersion: 2, scope: selected, modelMode: 'host', action, args: { sessionId: 'synthetic-session', turnKey: 'synthetic-turn', userText: query, ts: Date.now() } }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  return { data, file, recall, config, queue, requests, call, behavior: value => { behavior = value; } };
}

test('cold host first turn uses persisted vectors without bootstrap, chat calls, migrations or cross-owner hits', async t => {
  const f = await fixture(t), before = digest(await readFile(f.file)), files = await readdir(f.data);
  const result = await f.call('Where should I keep oranges?');
  assert.equal(result.recallMode, 'readonly_hybrid');
  assert.equal(result.recallFormat, 'quoted-v1'); assert.equal(result.lifecyclePending, true);
  assert.match(result.context, /sk_local/); assert.doesNotMatch(result.context, /sk_foreign|sk_archived|Private full procedure|Foreign private/);
  assert.equal(result.episodeId, undefined); assert.equal(f.queue.take(), null);
  assert.equal(f.requests.length, 1); assert.equal(f.requests[0].url, '/v1/embeddings');
  assert.ok(f.requests[0].body.input.every(text => text.includes('oranges') && !text.includes('Citrus')));
  assert.equal(digest(await readFile(f.file)), before); assert.deepEqual(await readdir(f.data), files);
});

test('missing scopes remain missing and local embedding defaults never download a model', async t => {
  const f = await fixture(t), before = digest(await readFile(f.file));
  const missing = await f.call('Citrus', other); assert.equal(missing.recallAvailable, false); assert.equal(f.requests.length, 0);
  Object.assign(f.config.embedding, { provider: 'local' });
  const result = await f.call('Citrus'); assert.equal(result.recallMode, 'readonly_keyword'); assert.match(result.context, /sk_local/);
  assert.equal(f.requests.length, 0); assert.equal(digest(await readFile(f.file)), before);
});

for (const behavior of ['failed', 'redirect', 'changed']) test(`cold recall ${behavior} embedding is not retried or silently switched`, async t => {
  const f = await fixture(t); f.behavior(behavior);
  const result = await f.call('Citrus');
  assert.equal(f.requests.length, 1);
  assert.equal(result.recallMode, behavior === 'changed' ? 'local_literal' : 'readonly_keyword');
  assert.match(result.context, /sk_local/); assert.doesNotMatch(result.context, /sk_foreign/);
  assert.equal(f.queue.take(), null);
});

test('cold recall honors cancellation before any model request', async t => {
  const f = await fixture(t), controller = new AbortController(); controller.abort();
  await assert.rejects(f.recall(namespace, { userText: 'Citrus' }, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(f.requests.length, 0);
});

for (const behavior of ['wait', 'invalid']) test(`cold recall ${behavior} query embedding degrades to keyword retrieval`, { timeout: 6000 }, async t => {
  const f = await fixture(t); f.behavior(behavior);
  const result = await f.call('Citrus');
  assert.equal(result.recallMode, 'readonly_keyword'); assert.match(result.context, /sk_local/);
  assert.equal(f.requests.length, 1); assert.equal(f.queue.take(), null);
});

test('legacy schema is read without migrations and falls back before sending an embedding query', async t => {
  const f = await fixture(t), data = join(f.data, '..', '..', other, 'data');
  await mkdir(data, { recursive: true });
  const file = join(data, 'memos.db'), db = memos.openDb({ filepath: file, agent: 'pi-desktop', wal: false });
  db.exec('CREATE TABLE skills (id TEXT, name TEXT, owner_agent_kind TEXT, owner_profile_id TEXT);');
  db.raw.prepare('INSERT INTO skills VALUES (?, ?, ?, ?)').run('sk_legacy', 'Citrus legacy reference', 'pi-desktop', other); db.close();
  const before = digest(await readFile(file));
  const result = await f.call('Citrus', other);
  assert.equal(result.recallMode, 'local_literal'); assert.match(result.context, /sk_legacy/);
  assert.equal(f.requests.length, 0); assert.equal(digest(await readFile(file)), before);
});

test('closed WAL database recall preserves the source database and absent sidecars', async t => {
  const f = await fixture(t, { wal: true }), before = await databaseFiles(f.data);
  assert.deepEqual(before.map(row => row.name), ['memos.db']);
  const result = await f.call('Where should I keep oranges?');
  assert.equal(result.recallMode, 'readonly_hybrid');
  assert.match(result.context, /sk_local/);
  assert.deepEqual(await databaseFiles(f.data), before);
});

test('active WAL recall sees commits past the checkpoint without touching source sidecars', async t => {
  const f = await fixture(t, { wal: true });
  const writer = memos.openDb({ filepath: f.file, agent: 'pi-desktop' });
  try {
    writer.exec('PRAGMA wal_autocheckpoint = 0; PRAGMA wal_checkpoint(TRUNCATE);');
    const main = digest(await readFile(f.file));
    writer.raw.prepare('UPDATE skills SET name = ? WHERE id = ?').run('Tamarind uncheckpointed', 'sk_local');
    assert.equal(digest(await readFile(f.file)), main);
    assert.ok((await stat(f.file + '-wal')).size > 32);
    const before = await databaseFiles(f.data);
    f.config.embedding.provider = 'local';
    const result = await f.call('Tamarind');
    assert.equal(result.recallMode, 'readonly_keyword');
    assert.match(result.context, /Tamarind uncheckpointed/);
    assert.deepEqual(await databaseFiles(f.data), before);
    writer.exec('BEGIN IMMEDIATE;');
    writer.raw.prepare('UPDATE skills SET name = ? WHERE id = ?').run('Tamarind uncommitted', 'sk_local');
    const duringWrite = await f.call('Tamarind');
    assert.equal(duringWrite.recallMode, 'readonly_keyword');
    assert.match(duringWrite.context, /Tamarind uncheckpointed/);
    assert.doesNotMatch(duringWrite.context, /uncommitted/);
  } finally { if (writer.raw.inTransaction) writer.exec('ROLLBACK;'); writer.close(); }
});

test('policy-only recall uses both keyword channels and filters owners before ranking', async t => {
  const f = await fixture(t);
  f.config.embedding.provider = 'local';
  const db = memos.openDb({ filepath: f.file, agent: 'pi-desktop', wal: false });
  try {
    const insert = db.raw.prepare(`INSERT INTO policies (id, owner_agent_kind, owner_profile_id, title, trigger, procedure, verification, boundary, status, support, gain, source_feedback_ids_json, created_at, updated_at)
      VALUES (?, 'pi-desktop', ?, ?, '', ?, '', '', 'active', 4, 0.7, '["synthetic-feedback"]', ?, ?)`);
    const now = Date.now();
    insert.run('pol_local', scope, 'Check storage', 'Keep kumquat peels dry. 橘皮晾干。', now, now);
    insert.run('pol_foreign', other, 'Check other storage', 'Kumquat 橘皮 private owner', now, now + 1);
    assert.ok(memos.makeRepos(db).policies.searchByText('"kumquat"', 8).some(row => row.id === 'pol_local'));
  } finally { db.close(); }
  for (const query of ['kumquat', '橘皮']) {
    const result = await f.call(query);
    assert.equal(result.recallMode, 'readonly_keyword');
    assert.match(result.context, /\[policy pol_local\]/);
    assert.doesNotMatch(result.context, /pol_foreign|private owner/);
  }
  assert.equal(f.requests.length, 0);
});

test('two slow embedding batches share the logical query deadline', { timeout: 6000 }, async t => {
  const f = await fixture(t);
  Object.assign(f.config.embedding, { batchSize: 1, maxInputTokens: 16 });
  f.behavior('slow');
  const query = 'Citrus storage and preparation require careful attention to shelf temperature.';
  const packet = await f.recall(namespace, { sessionId: 'synthetic-session', userText: query });
  assert.equal(f.requests.length, 2);
  assert.equal(packet.recallMode, 'readonly_keyword');
  assert.ok(packet.snippets.some(hit => hit.refId === 'sk_local'));
});

test('vague follow-ups skip unscoped search and contextual recall rejects incidental mentions', async t => {
  const f = await fixture(t, { wal: true });
  const writer = memos.openDb({ filepath: f.file, agent: 'pi-desktop' });
  try {
    writer.raw.prepare('UPDATE skills SET name = ? WHERE id = ?').run('MemOS 技能召回改进', 'sk_local');
    writer.raw.prepare('UPDATE skills SET name = ?, owner_profile_id = ? WHERE id = ?').run('REA 启动器缺少依赖，提到 MemOS', scope, 'sk_foreign');
  } finally { writer.close(); }
  const before = await databaseFiles(f.data);
  for (const prompt of ['现在对比原项目还缺少什么', '接下来还要做什么', 'What else is missing?', '先开发完成，其他的之后再说，开始吧MemOS 历史参考。\nREA 启动器缺少依赖']) {
    const result = await f.call(prompt);
    assert.equal(result.context, '');
    assert.equal(result.recallAvailable, false);
  }
  const result = await f.call('MemOS 技能召回', scope, 'recall');
  assert.equal(result.recallMode, 'readonly_keyword');
  assert.match(result.context, /sk_local/);
  assert.doesNotMatch(result.context, /sk_foreign|REA/);
  const unrelated = await f.call('Hermes 字体预览', scope, 'recall');
  assert.equal(unrelated.context, '');
  assert.equal(f.requests.length, 0);
  assert.deepEqual(await databaseFiles(f.data), before);
  assert.equal(f.queue.take(), null);
});
