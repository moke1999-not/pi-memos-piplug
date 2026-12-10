import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import test from 'node:test';

if (!process.env.PI_SCRATCH_DIR || resolve(process.env.PI_SCRATCH_DIR).split(/[\\/]/)[0].toLowerCase() === 'c:') {
  throw new Error('Set PI_SCRATCH_DIR to this session\'s D-drive scratch directory before running local storage tests.');
}
for (const name of ['TEMP', 'TMP', 'TMPDIR']) process.env[name] = process.env.PI_SCRATCH_DIR;
const require = createRequire(import.meta.url);
const { embedLocally, localEmbeddingIdentity, semanticSearch: searchWithScores, cachedSearch } = require('../semantic-search.cjs');
// Existing shape assertions deliberately ignore the new safe retrieval metadata.
async function semanticSearch(options) {
  const result = await searchWithScores(options);
  return { ...result, memories: result.memories.map(({ score, why, ...record }) => {
    assert.ok(Number.isFinite(score));
    assert.ok(why?.method);
    return record;
  }) };
}
const local = require('../local-memory.cjs');
const scope = { scope: 'a'.repeat(64), cubeId: `pi-project-${'b'.repeat(64)}`, library: 'default' };
const namedLibrary = '参考资料';
const named = {
  ...scope,
  library: namedLibrary,
  cubeId: 'pi-named-' + createHash('sha256').update(JSON.stringify([scope.cubeId, namedLibrary])).digest('hex'),
};
const sourceId = `pi-desktop-file-${'c'.repeat(64)}`;

async function fixture(t) {
  const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-semantic-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { filename: dbPath } = local.initialize(directory);
  return {
    directory,
    dbPath,
    write: run => local.withLocalStore(directory, { write: true }, run),
    search: options => semanticSearch({ directory, scope, query: 'new query', ...options }),
  };
}

function vectorEmbed(table, seen = []) {
  return async (texts, signal) => {
    signal?.throwIfAborted();
    return texts.map(text => {
      seen.push(text);
      assert.ok(Object.hasOwn(table, text), `Unexpected embedding input: ${text}`);
      return table[text];
    });
  };
}

test('ranks by normalized cosine across libraries and preserves the existing record shape', async t => {
  const { dbPath, write } = await fixture(t);
  const [large, aligned, opposed] = write(db => [
    local.add(db, scope, 'large direction'),
    local.add(db, named, 'aligned direction', 'preference'),
    local.add(db, scope, 'opposed direction'),
  ]);
  const seen = [];
  const embed = vectorEmbed({
    query: new Float32Array([1, 0]),
    'large direction': [1e300, 1e300],
    'aligned direction': [1e-300, 0],
    'opposed direction': [-3, 0],
  }, seen);
  const results = await semanticSearch({ dbPath, scope, libraries: [scope, named], query: ' query ', embed });
  assert.deepEqual(results, { memories: [
    { kind: 'preference', memoryId: aligned, text: 'aligned direction', library: named.library, cubeId: named.cubeId },
    { kind: 'text', memoryId: large, text: 'large direction', library: scope.library, cubeId: scope.cubeId },
    { kind: 'text', memoryId: opposed, text: 'opposed direction', library: scope.library, cubeId: scope.cubeId },
  ] });
  assert.equal(seen[0], 'query');
  assert.equal(seen.length, 4);
  const limited = await semanticSearch({ dbPath, scope: named, query: 'query', limit: 1, embed });
  assert.deepEqual(limited.memories, [{ kind: 'preference', memoryId: aligned, text: 'aligned direction' }]);
});

test('embeds only active rows matching the exact scope, cube, selected library, and kind', async t => {
  const { write, search } = await fixture(t);
  const id = write(db => {
    const active = local.add(db, named, 'active note');
    const trashed = local.add(db, named, 'trashed note');
    local.changeTrash(db, named, 'trash', { memoryId: trashed });
    local.add(db, { ...named, scope: 'd'.repeat(64) }, 'other scope');
    local.add(db, { ...named, cubeId: `pi-named-${'e'.repeat(64)}` }, 'other cube');
    local.add(db, { ...named, library: 'unselected' }, 'other library');
    local.add(db, scope, 'unselected default');
    local.addSource(db, named, 'active knowledge', sourceId);
    return active;
  });
  const seen = [];
  const embed = vectorEmbed({ 'new query': [1, 0], 'active note': [0, 1], 'active knowledge': [1, 0] }, seen);
  assert.deepEqual((await search({ libraries: [named], embed })).memories, [
    { kind: 'text', memoryId: id, text: 'active note', library: named.library, cubeId: named.cubeId },
  ]);
  const { memories } = await search({ scope: named, kind: 'knowledge', embed });
  assert.equal(memories.length, 1);
  assert.match(memories[0].memoryId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(memories[0], { kind: 'knowledge', memoryId: memories[0].memoryId, text: 'active knowledge', sourceId });
  assert.deepEqual(seen, ['new query', 'active note', 'new query', 'active knowledge']);
});

test('matches memory and individual preference, tool, and skill search kinds', async t => {
  const { write, search } = await fixture(t);
  const kinds = ['text', 'preference', 'tool', 'skill'];
  write(db => kinds.forEach(kind => local.add(db, scope, `stored ${kind}`, kind)));
  const embed = async texts => texts.map(() => [1]);
  assert.deepEqual((await search({ embed })).memories.map(item => item.kind).sort(), kinds.toSorted());
  for (const kind of kinds.slice(1)) {
    assert.deepEqual((await search({ embed, kind })).memories.map(item => item.kind), [kind]);
  }
});

test('rejects invalid targets and unavailable embeddings before passing text to the embedder', async t => {
  const { directory, search } = await fixture(t);
  const embed = () => assert.fail('The embedder must not be called');
  await assert.rejects(search(), { code: 'semantic_embedding_unavailable' });
  for (const options of [
    { dbPath: join(directory, 'memos-local.sqlite') },
    { directory: undefined, dbPath: join(directory, 'something-else.sqlite') },
    { directory: join(directory, 'missing') },
    { scope: { ...scope, scope: 'invalid' } },
    { libraries: [{ ...named, scope: 'f'.repeat(64) }] },
    { libraries: [{ ...named, cubeId: `pi-named-${'f'.repeat(64)}` }] },
    { libraries: [scope, scope] },
    { scope: named, libraries: [scope] },
    { query: 'a'.repeat(4001) },
    { query: 'abc\0def' },
    { query: '\uD800' },
    { kind: 'trash' },
    { limit: 11 },
  ]) await assert.rejects(search({ ...options, embed }));
  assert.deepEqual(await search({ embed }), { memories: [] });
});

test('rejects malformed embedding output and provider failures', async t => {
  const { write, search } = await fixture(t);
  write(db => local.add(db, scope, 'candidate'));
  for (const vector of [[0, 0], [NaN, 1], [Infinity, 1], ['1', 0], new Float32Array(4097)]) {
    await assert.rejects(search({ embed: async () => [vector, [1, 0]] }), { code: 'semantic_invalid_embedding' });
  }
  await assert.rejects(search({ embed: async () => [[1, 0]] }), { code: 'semantic_invalid_embedding' });
  await assert.rejects(search({ embed: vectorEmbed({ 'new query': [1, 0], candidate: [1] }) }), { code: 'semantic_invalid_embedding' });
  await assert.rejects(search({ embed: async () => { throw new Error('provider error'); } }), { code: 'semantic_embedding_failed' });
});

test('retrieves beyond 128 candidates in bounded batches and persists documents for repeat queries', async t => {
  const { directory, write, search } = await fixture(t);
  const ids = write(db => local.addBatch(db, scope, Array.from({ length: 300 }, (_, i) => ({ kind: 'text', text: `candidate ${i}` }))));
  const calls = [];
  const embed = async texts => {
    assert.ok(texts.length <= 128);
    calls.push([...texts]);
    return texts.map(text => text === 'new query' || text === 'candidate 299' ? [1, 0] : [0, 1]);
  };
  const result = await search({ embed, embeddingKey: 'endpoint-one/model-a/revision-1', debug: true });
  assert.equal(result.memories[0].memoryId, ids[299]);
  assert.equal(result.debug.candidates, 300);
  assert.deepEqual(calls.map(batch => batch.length), [128, 128, 45]);
  calls.length = 0;
  const repeat = await search({ embed, embeddingKey: 'endpoint-one/model-a/revision-1', debug: true });
  assert.equal(repeat.debug.cached, 300);
  assert.equal(repeat.memories[0].memoryId, ids[299]);
  assert.deepEqual(calls, [['new query']]);
  assert.equal(local.withLocalStore(directory, {}, db => local.indexStatus(db, scope)).vectors, 300);
});

test('revalidates the entire active scope after embedding, including concurrent edits and trash moves', async t => {
  const { write, search } = await fixture(t);
  const id = write(db => local.add(db, scope, 'candidate'));
  for (const mutate of [
    db => db.prepare('UPDATE local_memories SET content=? WHERE id=?').run('edited candidate', id),
    db => local.changeTrash(db, scope, 'trash', { memoryId: id }),
  ]) {
    const embed = async texts => {
      write(mutate);
      return texts.map(() => [1]);
    };
    await assert.rejects(search({ embed }), { code: 'semantic_candidates_changed' });
  }
  assert.deepEqual(await search({ embed: () => assert.fail('Trashed candidate was embedded') }), { memories: [] });
});

test('honors cancellation before and during an in-flight embedding', async t => {
  const { write, search } = await fixture(t);
  write(db => local.add(db, scope, 'candidate'));
  const aborted = AbortSignal.abort();
  await assert.rejects(search({ signal: aborted, embed: () => assert.fail('Search was already aborted') }), { name: 'AbortError' });
  const controller = new AbortController();
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const pending = search({ signal: controller.signal, embed: (_texts, signal) => {
    assert.equal(signal, controller.signal);
    started();
    return new Promise(() => {});
  } });
  await ready;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('loopback adapter pins the configured model and URL across bounded calls and orders vectors by index', async t => {
  const { directory } = await fixture(t);
  const configPath = join(directory, 'semantic-embedding.json');
  await writeFile(configPath, JSON.stringify({ port: 1234, model: 'local-model' }));
  const requests = [];
  const pi = {
    plugin: { getDataPath: async () => directory },
    net: {
      getCapabilities: async () => ({ fetchRedirectModes: ['error'], binaryResponseBody: true, maxResponseBodyBytes: 16384 }),
      fetch: async request => {
        requests.push(request);
        const { input } = JSON.parse(request.body);
        await writeFile(configPath, JSON.stringify({ port: 1235, model: 'alternate-model' }));
        const data = input.map((text, index) => ({ index, embedding: [Number(text)] })).reverse();
        return { status: 200, bodyBase64: Buffer.from(JSON.stringify({ model: 'local-model', data })).toString('base64') };
      },
    },
  };
  const inputs = Array.from({ length: 10 }, (_, index) => String(index + 1));
  assert.deepEqual(await embedLocally(pi, inputs), inputs.map(text => [Number(text)]));
  assert.deepEqual(requests.map(request => JSON.parse(request.body).input.length), [8, 2]);
  for (const request of requests) {
    assert.equal(request.url, 'http://127.0.0.1:1234/v1/embeddings');
    assert.equal(request.redirect, 'error');
    assert.equal(request.responseType, 'base64');
    assert.equal(request.maxResponseBytes, 16384);
    assert.equal(JSON.parse(request.body).model, 'local-model');
  }
});

test('loopback adapter refuses absent or invalid configuration, unsupported hosts, redirects, and oversized responses', async t => {
  const { directory } = await fixture(t);
  const configPath = join(directory, 'semantic-embedding.json');
  const pi = {
    plugin: { getDataPath: async () => directory },
    net: { fetch: async () => assert.fail('Unexpected network call') },
  };
  await assert.rejects(embedLocally(pi, ['test']), { code: 'semantic_embedding_unavailable' });
  await writeFile(configPath, JSON.stringify({ endpoint: 'https://example.test/v1/embeddings', port: 1234, model: 'my-model' }));
  await assert.rejects(embedLocally(pi, ['test']), { code: 'semantic_embedding_unavailable' });
  await writeFile(configPath, JSON.stringify({ port: 1234, model: 'my-model' }));
  await assert.rejects(embedLocally(pi, ['test']), { code: 'semantic_embedding_unavailable' });

  pi.net.getCapabilities = async () => ({ fetchRedirectModes: ['error'], binaryResponseBody: true, maxResponseBodyBytes: 64 });
  pi.net.fetch = async () => ({ status: 307 });
  await assert.rejects(embedLocally(pi, ['test']), { code: 'semantic_embedding_failed' });
  pi.net.fetch = async () => ({ status: 200, bodyBase64: Buffer.alloc(65).toString('base64') });
  await assert.rejects(embedLocally(pi, ['test']), { code: 'semantic_invalid_embedding' });

  pi.net.getCapabilities = async () => ({ fetchRedirectModes: ['error'], binaryResponseBody: true, maxResponseBodyBytes: 4096 });
  for (const payload of [
    { model: 'different-model', data: [{ index: 0, embedding: [1] }] },
    { model: 'my-model', data: [{ index: 1, embedding: [1] }] },
    { model: 'my-model', data: [{ index: 0, embedding: ['1'] }] },
  ]) {
    pi.net.fetch = async () => ({ status: 200, bodyBase64: Buffer.from(JSON.stringify(payload)).toString('base64') });
    await assert.rejects(embedLocally(pi, ['test']), { code: 'semantic_invalid_embedding' });
  }
});

test('declared embedding settings override the file, with fallback only when both settings are empty', async t => {
  const { directory } = await fixture(t);
  await writeFile(join(directory, 'semantic-embedding.json'), JSON.stringify({ port: 1234, model: 'file-model' }));
  let settings = { semanticEmbeddingPort: 4321, semanticEmbeddingModel: 'settings-model' };
  let fileLookups = 0;
  const requests = [];
  const pi = {
    plugin: {
      getSettings: async () => settings,
      getDataPath: async () => { fileLookups++; return directory; },
    },
    net: {
      getCapabilities: async () => ({ fetchRedirectModes: ['error'], binaryResponseBody: true, maxResponseBodyBytes: 4096 }),
      fetch: async request => {
        requests.push(request);
        const { model } = JSON.parse(request.body);
        return { status: 200, bodyBase64: Buffer.from(JSON.stringify({ model, data: [{ index: 0, embedding: [1] }] })).toString('base64') };
      },
    },
  };
  assert.deepEqual(await embedLocally(pi, ['query']), [[1]]);
  assert.equal(requests[0].url, 'http://127.0.0.1:4321/v1/embeddings');
  assert.equal(JSON.parse(requests[0].body).model, 'settings-model');

  for (settings of [
    { semanticEmbeddingPort: 4321 },
    { semanticEmbeddingModel: 'settings-model' },
    { semanticEmbeddingPort: 0, semanticEmbeddingModel: 'settings-model' },
    { semanticEmbeddingPort: 65536, semanticEmbeddingModel: 'settings-model' },
    { semanticEmbeddingPort: 4321, semanticEmbeddingModel: ' ' },
  ]) await assert.rejects(embedLocally(pi, ['query']), { code: 'semantic_embedding_unavailable' });
  assert.equal(requests.length, 1);
  assert.equal(fileLookups, 0);

  settings = { semanticEmbeddingPort: 0, semanticEmbeddingModel: '' };
  assert.deepEqual(await embedLocally(pi, ['query']), [[1]]);
  assert.equal(requests[1].url, 'http://127.0.0.1:1234/v1/embeddings');
  assert.equal(JSON.parse(requests[1].body).model, 'file-model');
  assert.equal(fileLookups, 1);
});

test('persistent vectors separate providers, models, revisions, dimensions and scope', async t => {
  const { directory, write, search } = await fixture(t);
  write(db => local.add(db, scope, 'candidate'));
  const calls = [];
  const embed = async texts => { calls.push([...texts]); return texts.map(() => [1, 0]); };
  for (const embeddingKey of ['endpoint-a/model-a/r1', 'endpoint-b/model-a/r1', 'endpoint-a/model-b/r1', 'endpoint-a/model-a/r2']) {
    calls.length = 0;
    await search({ embed, embeddingKey });
    assert.equal(calls.flat().length, 2);
    calls.length = 0;
    await search({ embed, embeddingKey });
    assert.deepEqual(calls, [['new query']]);
  }
  await assert.rejects(search({ embeddingKey: 'endpoint-a/model-a/r1', embed: async texts => texts.map(() => [1]) }), { code: 'semantic_invalid_embedding' });
  const other = { ...scope, scope: 'e'.repeat(64) };
  write(db => local.add(db, other, 'candidate'));
  calls.length = 0;
  await search({ scope: other, embed, embeddingKey: 'endpoint-a/model-a/r1' });
  assert.equal(calls.flat().length, 2);
  const before = local.withLocalStore(directory, {}, db => db.prepare('SELECT count(*) AS n FROM local_memory_vectors').get().n);
  assert.equal(before, 5);
});

test('scope checks, corrections, cancellation and later-batch failure never publish stale vector caches', async t => {
  const { directory, write, search } = await fixture(t);
  const old = write(db => local.add(db, scope, 'candidate'));
  let allowed = true;
  await assert.rejects(search({ embeddingKey: 'scope-check', checkScope: async () => allowed, embed: async texts => {
    allowed = false; return texts.map(() => [1]);
  } }), { code: 'semantic_scope_changed' });
  await assert.rejects(search({ embeddingKey: 'correction-check', embed: async texts => {
    write(db => local.feedback(db, scope, old, 'corrected candidate'));
    return texts.map(() => [1]);
  } }), { code: 'semantic_candidates_changed' });
  write(db => local.addBatch(db, scope, Array.from({ length: 130 }, (_, i) => ({ kind: 'text', text: `more ${i}` }))));
  let batches = 0;
  await assert.rejects(search({ embeddingKey: 'failed-batch', embed: async texts => {
    if (++batches === 2) throw new Error('provider failed');
    return texts.map(() => [1]);
  } }), { code: 'semantic_embedding_failed' });
  assert.equal(local.withLocalStore(directory, {}, db => local.indexStatus(db, scope)).vectors, 0);
  const controller = new AbortController();
  await assert.rejects(search({ embeddingKey: 'cancel-check', signal: controller.signal, embed: async texts => {
    controller.abort(); return texts.map(() => [1]);
  } }), { name: 'AbortError' });
  assert.equal(local.withLocalStore(directory, {}, db => local.indexStatus(db, scope)).vectors, 0);
});

test('cached recall is read-only, model-specific and excludes deleted or superseded records', async t => {
  const { directory, write, search } = await fixture(t);
  const id = write(db => local.add(db, scope, 'unrelated wording'));
  const embeddingKey = 'cached/model/r1';
  await search({ embeddingKey, embed: async texts => texts.map(() => [1]) });
  const cached = () => cachedSearch({ directory, scope, query: 'new query', embeddingKey });
  assert.equal(cached().memories[0].memoryId, id);
  assert.deepEqual(cachedSearch({ directory, scope, query: 'new query', embeddingKey: 'different/model' }).memories, []);
  const corrected = write(db => local.feedback(db, scope, id, 'revised unrelated wording')).memoryId;
  assert.deepEqual(cached().memories, []);
  await search({ embeddingKey, embed: async texts => texts.map(() => [1]) });
  assert.equal(cached().memories[0].memoryId, corrected);
  write(db => local.deleteMemory(db, scope, corrected));
  assert.deepEqual(cached().memories, []);
});

test('local embedding identity includes effective legacy file settings and detects changes', async t => {
  const { directory } = await fixture(t);
  const file = join(directory, 'semantic-embedding.json');
  const pi = { plugin: { getSettings: async () => ({}), getDataPath: async () => directory } };
  await writeFile(file, JSON.stringify({ port: 1234, model: 'model-one' }));
  const first = await localEmbeddingIdentity(pi);
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.equal(await localEmbeddingIdentity(pi), first);
  await writeFile(file, JSON.stringify({ port: 1234, model: 'model-two' }));
  assert.notEqual(await localEmbeddingIdentity(pi), first);
  pi.plugin.getSettings = async () => ({ semanticEmbeddingPort: 1234, semanticEmbeddingModel: 'model-one' });
  assert.equal(await localEmbeddingIdentity(pi), first);
});
