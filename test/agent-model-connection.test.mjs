import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
const entry = new URL('../main.js', import.meta.url), require = createRequire(entry);
const local = require('./local-memory.cjs');
const { saveModelConnection } = require('./model-connections.cjs');
const source = await readFile(entry, 'utf8');
const binary = value => ({ status: 200, bodyBase64: Buffer.from(JSON.stringify(value)).toString('base64') });
async function fixture(t) {
  const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-agent-models-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  local.initialize(directory);
  const settings = { localMemoryPath: directory, userId: 'fixture', projectIsolation: false, sessionIsolation: true, libraryNames: 'notes' };
  const sessions = new Map([['a', { sessionId: 'a', projectPath: directory, projectId: 1 }], ['b', { sessionId: 'b', projectPath: directory, projectId: 1 }]]);
  const tools = new Map(), requests = [];
  const pi = {
    plugin: { getSettings: async () => ({ ...settings }), getDataPath: async () => directory },
    session: { get: async ({ sessionId }) => ({ ...sessions.get(sessionId) }), getActive: async () => ({ ...sessions.get('b') }) },
    workspace: { get: async () => ({ path: directory }) },
    agent: { registerTool: async tool => tools.set(tool.name, tool), unregisterTool: async () => {} },
    net: { getCapabilities: async () => ({ fetchRedirectModes: ['error'], binaryResponseBody: true, maxResponseBodyBytes: 1048576 }), fetch: async request => {
      requests.push(request);
      const payload = JSON.parse(request.body);
      return binary({ model: payload.model, data: payload.input.map((_, index) => ({ index, embedding: [1, 0] })) });
    } },
  };
  const sandbox = { module: { exports: {} }, require, pi, process, Buffer, AbortSignal, AbortController, console };
  runInNewContext(source, sandbox);
  await sandbox.module.exports.onLoad(); t.after(() => sandbox.module.exports.onUnload());
  const call = (args, context = {}) => tools.get('memory').execute(args, { sessionId: 'a', ...context });
  const save = (feature, patch = {}) => saveModelConnection(pi, feature, { expectedRevision: '', endpoint: 'https://models.example.test/v1', model: 'selected-' + feature, apiKey: ['fixture', 'only', 'key'].join('-'), ...patch });
  return { directory, settings, sessions, tools, pi, requests, call, save };
}

test('Agent can read saved connection identity without network, memory scope or secret disclosure', async t => {
  const f = await fixture(t); f.settings.userId = '';
  const saved = await f.save('embedding');
  const result = await f.call({ action: 'model_connection', feature: 'embedding' });
  assert.equal(result.feature, 'embedding'); assert.equal(result.endpoint, saved.endpoint); assert.equal(result.model, saved.model); assert.equal(result.revision, saved.revision);
  assert.equal(result.apiKeyConfigured, true); assert.equal(result.apiKey, undefined); assert.doesNotMatch(JSON.stringify(result), /fixture-only-key/);
  assert.equal((await f.call({ action: 'model_connection', feature: 'vision' })).revision, ''); assert.equal(f.requests.length, 0);
  await assert.rejects(f.call({ action: 'model_connection', feature: 'constructor' }), /类型/);
  const schema = f.tools.get('memory').schema;
  assert.ok(schema.properties.action.enum.includes('model_connection')); assert.ok(schema.properties.connectionRevision); assert.ok(schema.properties.confirmed);
});

test('Agent explicitly confirms saved embeddings and sends only its selected session/library/category', async t => {
  const f = await fixture(t); const saved = await f.save('embedding');
  await f.call({ action: 'remember', text: 'approved candidate' });
  await f.call({ action: 'remember', text: 'other session' }, { sessionId: 'b' });
  await f.call({ action: 'remember', text: 'other library', library: 'notes' });
  await f.call({ action: 'remember', text: 'other category', memoryKind: 'preference' });
  const input = { action: 'search', text: 'query', searchMode: 'semantic', kind: 'tool', connectionRevision: saved.revision };
  // A tool-only record leaves ordinary/preference material out of the request.
  await f.call({ action: 'remember', text: 'approved tool candidate', memoryKind: 'tool' });
  await assert.rejects(f.call(input), /确认/); assert.equal(f.requests.length, 0);
  const result = await f.call({ ...input, confirmed: true });
  assert.equal(result.memories.length, 1); assert.equal(result.memories[0].text, 'approved tool candidate');
  assert.deepEqual(JSON.parse(f.requests[0].body).input, ['query', 'approved tool candidate']);
  assert.equal(f.requests[0].url, saved.endpoint + '/embeddings'); assert.equal(f.requests[0].headers.Authorization, 'Bearer fixture-only-key');
  await f.call({ ...input, confirmed: true }); assert.deepEqual(JSON.parse(f.requests[1].body).input, ['query']);
});

test('saved model selection is opt-in, revision-bound and never silently replaces local configuration', async t => {
  const f = await fixture(t); const saved = await f.save('embedding'); await f.call({ action: 'remember', text: 'candidate' });
  const input = { action: 'search', text: 'query', searchMode: 'semantic' };
  await assert.rejects(f.call(input), { code: 'semantic_embedding_unavailable' }); assert.equal(f.requests.length, 0);
  await assert.rejects(f.call({ ...input, confirmed: true }), /确认|连接/);
  await f.save('embedding', { expectedRevision: saved.revision, model: 'new-model' });
  await assert.rejects(f.call({ ...input, confirmed: true, connectionRevision: saved.revision }), { code: 'CONNECTION_CHANGED' }); assert.equal(f.requests.length, 0);
  for (const args of [
    { action: 'remember', text: 'no send', connectionRevision: saved.revision, confirmed: true },
    { action: 'search', text: 'query', searchMode: 'fulltext', connectionRevision: saved.revision, confirmed: true },
    { action: 'search', text: 'query', feature: 'embedding' },
  ]) await assert.rejects(f.call(args));
});

test('Agent saved-model image imports require confirmation, use the exact vision target and store scoped text', async t => {
  const f = await fixture(t), saved = await f.save('vision');
  const image = Buffer.from('89504e470d0a1a0a000000', 'hex');
  f.pi.fs = { readRange: async () => ({ bytes: image, totalSize: image.length }) };
  f.pi.net.fetch = async request => { f.requests.push(request); return binary({ choices: [{ message: { content: 'approved visual archive' } }] }); };
  const input = { action: 'import_file', path: 'image.png', describeImage: true, connectionRevision: saved.revision };
  await assert.rejects(f.call(input), /确认/); assert.equal(f.requests.length, 0);
  const result = await f.call({ ...input, confirmed: true }); assert.equal(result.stored, 1);
  const request = f.requests[0], payload = JSON.parse(request.body); assert.equal(request.url, saved.endpoint + '/chat/completions'); assert.equal(payload.model, saved.model);
  assert.equal(payload.messages[0].content[1].image_url.url, 'data:image/png;base64,' + image.toString('base64'));
  assert.equal((await f.call({ action: 'search', text: 'visual', kind: 'knowledge' })).memories.length, 1);
  assert.equal((await f.call({ action: 'search', text: 'visual', kind: 'knowledge' }, { sessionId: 'b' })).memories.length, 0);
});

test('cancelled or changed connections discard results and provider errors are not replayed', async t => {
  const f = await fixture(t); const saved = await f.save('embedding'); await f.call({ action: 'remember', text: 'candidate' });
  const input = { action: 'search', text: 'query', searchMode: 'hybrid', connectionRevision: saved.revision, confirmed: true };
  await assert.rejects(f.call(input, { signal: AbortSignal.abort() })); assert.equal(f.requests.length, 0);
  const fetch = f.pi.net.fetch;
  f.pi.net.fetch = async request => { const result = await fetch(request); await f.save('embedding', { expectedRevision: saved.revision, model: 'changed' }); return result; };
  await assert.rejects(f.call(input), /改变|嵌入模型调用失败/); assert.equal(f.requests.length, 1);
  const current = await f.call({ action: 'model_connection', feature: 'embedding' });
  f.pi.net.fetch = async request => { f.requests.push(request); throw Error('controlled failure'); };
  await assert.rejects(f.call({ ...input, connectionRevision: current.revision }), { code: 'semantic_embedding_failed' }); assert.equal(f.requests.length, 2);
  const index = local.withLocalStore(f.directory, {}, db => db.prepare('SELECT count(*) AS n FROM local_memory_vectors').get().n); assert.equal(index, 0);
});

test('in-flight cancellation and project scope changes discard saved-model results without caching', async t => {
  for (const mode of ['cancel', 'scope']) await t.test(mode, async t => {
    const f = await fixture(t); f.settings.sessionIsolation = false; f.settings.projectIsolation = true;
    const saved = await f.save('embedding'); await f.call({ action: 'remember', text: 'candidate' });
    const controller = new AbortController(), fetch = f.pi.net.fetch;
    f.pi.net.fetch = async request => {
      const response = await fetch(request);
      if (mode === 'cancel') controller.abort();
      else f.sessions.get('a').projectId = 9;
      return response;
    };
    await assert.rejects(f.call({ action: 'search', text: 'query', searchMode: 'semantic', connectionRevision: saved.revision, confirmed: true }, { signal: controller.signal }));
    assert.equal(f.requests.length, 1);
    assert.equal(local.withLocalStore(f.directory, {}, db => db.prepare('SELECT count(*) AS n FROM local_memory_vectors').get().n), 0);
  });
});

test('joint saved-model search stops batches and caching when a selected library is removed', async t => {
  for (const searchMode of ['semantic', 'hybrid']) await t.test(searchMode, async t => {
    const f = await fixture(t), saved = await f.save('embedding');
    await f.call({ action: 'remember', text: 'default candidate' });
    for (let i = 0; i < 12; i++) await f.call({ action: 'remember', library: 'notes', text: 'named candidate ' + i });
    const input = { action: 'search', text: 'query', libraries: ['default', 'notes'], searchMode, connectionRevision: saved.revision, confirmed: true };
    const fetch = f.pi.net.fetch;
    f.pi.net.fetch = async request => {
      const response = await fetch(request);
      f.settings.libraryNames = '';
      return response;
    };
    await assert.rejects(f.call(input));
    assert.equal(f.requests.length, 1, 'removed library must stop the next embedding batch');
    const vectorCount = () => local.withLocalStore(f.directory, {}, db => db.prepare('SELECT count(*) AS n FROM local_memory_vectors').get().n);
    assert.equal(vectorCount(), 0, 'partial results must not enter the cache');
    f.settings.libraryNames = 'notes';
    f.pi.net.fetch = fetch;
    const result = await f.call(input);
    assert.ok(result.memories.some(record => record.library === 'notes'));
    assert.equal(vectorCount(), 13);
    await f.call(input);
    assert.deepEqual(JSON.parse(f.requests.at(-1).body).input, ['query']);
  });
});
