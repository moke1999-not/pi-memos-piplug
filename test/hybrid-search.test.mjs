import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import local from '../local-memory.cjs';
import semantic from '../semantic-search.cjs';

if (!process.env.PI_SCRATCH_DIR || resolve(process.env.PI_SCRATCH_DIR).split(/[\\/]/)[0].toLowerCase() === 'c:') {
  throw new Error('Set PI_SCRATCH_DIR to this session scratch directory on D:.');
}
for (const name of ['TEMP', 'TMP', 'TMPDIR']) process.env[name] = process.env.PI_SCRATCH_DIR;
const scope = { scope: 'a'.repeat(64), cubeId: 'pi-project-' + 'b'.repeat(64), library: 'default' };
const named = { ...scope, library: '研发', cubeId: 'pi-named-' + createHash('sha256').update(JSON.stringify([scope.cubeId, '研发'])).digest('hex') };
async function fixture(t) {
  const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-hybrid-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { filename } = local.initialize(directory);
  return { directory, filename,
    read: run => local.withLocalStore(directory, {}, run),
    write: run => local.withLocalStore(directory, { write: true }, run) };
}

test('fulltext ranks tokens independently of word order, Chinese bigrams and short characters', async t => {
  const { read, write } = await fixture(t);
  const [both, one, chinese] = write(db => [
    local.add(db, scope, 'quartz storage'),
    local.add(db, scope, 'quartz unrelated irrelevant'),
    local.add(db, scope, '项目使用中文搜索和持久记忆'),
  ]);
  write(db => local.prepareSearchIndex(db));
  const words = read(db => local.fullTextSearch(db, scope, 'storage quartz', { debug: true }));
  assert.equal(words.memories[0].memoryId, both);
  assert.ok(words.memories.some(row => row.memoryId === one));
  assert.equal(words.debug.mode, 'fts5');
  for (const query of ['中文搜索', '文搜', '中']) {
    assert.equal(read(db => local.fullTextSearch(db, scope, query)).memories[0].memoryId, chinese);
  }
  assert.deepEqual(read(db => local.search(db, scope, 'storage quartz')).memories, []);
  for (const query of ['" OR 1=1 --', '* : NOT NEAR()', "' UNION SELECT secrets"]) {
    assert.doesNotThrow(() => read(db => local.fullTextSearch(db, scope, query)));
  }
  for (const options of [{ limit: 0 }, { limit: 11 }, { kind: 'trash' }]) {
    assert.throws(() => read(db => local.fullTextSearch(db, scope, 'quartz', options)));
  }
});

test('fulltext libraries are configured root descendants; kinds and owners never cross', async t => {
  const { read, write } = await fixture(t);
  const ids = write(db => [
    local.add(db, scope, 'needle default'),
    local.add(db, named, 'needle named', 'tool'),
    local.add(db, { ...named, scope: 'e'.repeat(64) }, 'needle other owner'),
  ]);
  write(db => local.addSource(db, named, 'needle knowledge', 'pi-desktop-file-' + 'c'.repeat(64)));
  write(db => local.prepareSearchIndex(db));
  const libraries = [scope, named];
  const found = read(db => local.fullTextSearch(db, scope, 'needle', { libraries })).memories;
  assert.deepEqual(found.map(row => row.memoryId).sort(), ids.slice(0, 2).sort());
  assert.ok(found.every(row => row.library && row.cubeId));
  assert.equal(read(db => local.fullTextSearch(db, scope, 'needle', { libraries, kind: 'tool' })).memories[0].memoryId, ids[1]);
  assert.equal(read(db => local.fullTextSearch(db, scope, 'needle', { libraries, kind: 'knowledge' })).memories.length, 1);
  for (const libraries of [[{ ...named, scope: 'e'.repeat(64) }], [{ ...named, cubeId: 'pi-named-' + 'f'.repeat(64) }], [scope, scope], []]) {
    assert.throws(() => read(db => local.fullTextSearch(db, scope, 'needle', { libraries })));
  }
});

test('hybrid uses RRF across lexical and semantic rankings, persistent docs and read-only cached query vectors', async t => {
  const { directory, filename, read, write } = await fixture(t);
  const [lexical, semanticId] = write(db => [local.add(db, scope, 'quartz'), local.add(db, scope, 'unrelated concept')]);
  const calls = [];
  const embed = async texts => {
    calls.push([...texts]);
    return texts.map(text => text === 'quartz' ? [0, 1] : text === 'meaning query quartz' ? [1, 0] : [1, 0]);
  };
  const options = { directory, scope, query: 'meaning query quartz', embeddingKey: 'hybrid-endpoint/model/r1', embed, mode: 'hybrid' };
  const result = await semantic.semanticSearch(options);
  assert.equal(result.memories[0].memoryId, lexical);
  assert.equal(result.memories[0].why.method, 'rrf');
  assert.equal(result.memories[0].why.fullTextRank, 1);
  assert.ok(Math.abs(result.memories[0].score - (1 / 61 + 1 / 62)) < 1e-12);
  assert.equal(result.memories[1].memoryId, semanticId);
  const bytes = await readFile(filename);
  const cached = semantic.cachedSearch(options);
  assert.deepEqual(cached.memories, result.memories);
  assert.deepEqual(await readFile(filename), bytes);
  assert.equal(calls.length, 1);
  calls.length = 0;
  await semantic.semanticSearch(options);
  assert.deepEqual(calls, [['meaning query quartz']]);
  const old = lexical;
  const replacement = write(db => local.feedback(db, scope, old, 'quartz corrected')).memoryId;
  const fresh = await semantic.semanticSearch(options);
  assert.ok(!fresh.memories.some(row => row.memoryId === old));
  assert.ok(fresh.memories.some(row => row.memoryId === replacement));
  assert.equal(read(db => local.indexStatus(db, scope)).vectors, 2);
});

test('explicit fulltext may migrate, automatic read-only fallback cannot mutate a v1 store', async t => {
  const { filename, read, write } = await fixture(t);
  const id = write(db => local.add(db, scope, 'useful multilingual 中文记忆'));
  const bytes = await readFile(filename);
  assert.equal(read(db => local.fullTextSearch(db, scope, '中文记忆', { debug: true })).debug.mode, 'readonly-fallback');
  assert.equal(read(db => local.indexStatus(db, scope)).version, 1);
  assert.deepEqual(await readFile(filename), bytes);
  assert.equal(write(db => local.fullTextSearch(db, scope, 'multilingual')).memories[0].memoryId, id);
  assert.equal(read(db => local.indexStatus(db, scope)).version, 4);
});
