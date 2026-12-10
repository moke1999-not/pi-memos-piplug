import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { join, parse, resolve } from 'node:path';
import test from 'node:test';
import backup from '../backup.cjs';
import local from '../local-memory.cjs';

const scratchSetting = process.env.MEMOS_TEST_SCRATCH_DIR ?? process.env.PI_SCRATCH_DIR;
if (!scratchSetting) throw new Error('Set MEMOS_TEST_SCRATCH_DIR or PI_SCRATCH_DIR to a scratch directory.');
for (const name of ['TEMP', 'TMP', 'TMPDIR']) process.env[name] = scratchSetting;
const scratch = await realpath(resolve(scratchSetting));
if (process.platform === 'win32' && parse(scratch).root.toLowerCase() !== 'd:\\') {
  throw new Error('Run local transfer tests in a scratch directory on D:.');
}

const scope = { scope: 'a'.repeat(64), cubeId: `pi-project-${'b'.repeat(64)}`, library: 'transfer' };
const target = { scope: 'e'.repeat(64), cubeId: `pi-named-${'f'.repeat(64)}`, library: 'restored' };
const sourceId = `pi-desktop-file-${'1'.repeat(64)}`;
const trashedSource = `pi-desktop-file-${'2'.repeat(64)}`;
const fragments = ' '.repeat(4000) + 'fragment from source';

async function fixture(t) {
  const directory = await mkdtemp(join(scratch, 'memos-local-transfer-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { filename } = local.initialize(directory);
  return {
    read: run => local.withLocalStore(directory, {}, run),
    write: run => local.withLocalStore(directory, { write: true }, run),
    bytes: () => readFile(filename),
  };
}
function version(db) { return db.prepare('PRAGMA user_version').get().user_version; }
function signed(snapshot) {
  snapshot.sha256 = createHash('sha256').update(JSON.stringify(snapshot.records)).digest('hex');
  return JSON.stringify(snapshot);
}

test('classified batches are atomic and preserve active and trashed records through v2 to v3', async t => {
  const store = await fixture(t);
  const [active, trashed] = store.write(db => local.addBatch(db, scope, [
    { kind: 'text', text: 'plain text' }, { kind: 'preference', text: 'stored preference' },
  ]));
  assert.equal(store.read(version), 1);
  store.write(db => local.changeTrash(db, scope, 'trash', { memoryId: trashed }));
  assert.equal(store.read(version), 2);
  const original = await store.bytes();
  assert.throws(() => store.write(db => local.addBatch(db, scope, [
    { kind: 'tool', text: 'first valid entry' }, { kind: 'skill', text: '\ud800' },
  ])), /文本/);
  assert.deepEqual(await store.bytes(), original);
  const [tool, skill] = store.write(db => local.addBatch(db, scope, [
    { kind: 'tool', text: 'external tool' }, { kind: 'skill', text: 'external skill' },
  ]));
  assert.equal(store.read(version), 3);
  assert.equal(store.read(db => local.get(db, scope, active).text), 'plain text');
  assert.equal(store.read(db => local.list(db, scope, { kind: 'preference', trash: true })).memories[0].memoryId, trashed);
  assert.equal(store.read(db => local.list(db, scope, { kind: 'tool' })).memories[0].memoryId, tool);
  assert.equal(store.read(db => local.get(db, scope, skill, 'skill').text), 'external skill');
  assert.throws(() => store.read(db => local.get(db, target, skill, 'skill')), /找不到/);
  assert.equal(store.read(db => local.search(db, scope, 'external')).memories.length, 2);
  for (const [kind, id] of [['tool', tool], ['skill', skill]]) {
    assert.deepEqual(store.read(db => local.search(db, scope, 'external', { kind })).memories.map(row => row.memoryId), [id]);
  }
  assert.equal(store.read(db => local.search(db, scope, 'external', { kind: 'preference' })).memories.length, 0);
  const { memoryId } = store.write(db => local.feedback(db, scope, skill, 'skill correction'));
  assert.equal(store.read(db => local.get(db, scope, memoryId)).kind, 'skill');
  store.write(db => local.changeTrash(db, scope, 'trash', { memoryId: tool, kind: 'tool' }));
  assert.equal(store.read(db => local.list(db, scope, { kind: 'tool', trash: true })).memories[0].memoryId, tool);
  store.write(db => local.changeTrash(db, scope, 'restore', { memoryId: tool, kind: 'tool' }));
  assert.equal(store.write(db => local.deleteMemory(db, scope, tool, 'tool')).deleted, true);
  assert.equal(store.read(db => db.prepare('PRAGMA quick_check').get().quick_check), 'ok');
});

test('snapshot export uses the exact scope and round-trips scoped rows with a read-only preview', async t => {
  const origin = await fixture(t);
  const store = await fixture(t);
  origin.write(db => {
    local.add(db, { ...scope, library: 'another' }, 'excluded library');
    local.add(db, { ...scope, cubeId: target.cubeId }, 'excluded cube');
    local.add(db, { ...scope, scope: target.scope }, 'excluded user');
    local.add(db, scope, 'saved text');
    local.add(db, scope, 'saved preference', 'preference');
    local.add(db, scope, 'saved tool', 'tool');
    const skill = local.add(db, scope, 'saved skill', 'skill');
    local.changeTrash(db, scope, 'trash', { memoryId: skill, kind: 'skill' });
    assert.equal(local.addSource(db, scope, fragments, sourceId), 2);
    local.addSource(db, scope, 'trashed source text', trashedSource);
    local.changeTrash(db, scope, 'trash', { sourceId: trashedSource });
  });
  const content = origin.read(db => local.exportSnapshot(db, scope));
  assert.equal(JSON.parse(content).records.length, 7);
  for (const value of [scope.scope, scope.cubeId, scope.library, 'excluded']) assert.ok(!content.includes(value));
  const original = await store.bytes();
  const preview = store.read(db => local.importSnapshot(db, target, content, { preview: true }));
  assert.deepEqual(preview, { format: 'snapshot', preview: true, total: 7, added: 7, skipped: 0, conflicts: 0, sourceConflicts: 0 });
  assert.deepEqual(await store.bytes(), original);
  assert.equal(store.read(version), 1);
  assert.equal(store.write(db => local.importSnapshot(db, target, content)).added, 7);
  assert.equal(store.read(version), 3);
  assert.equal(store.read(db => local.exportSnapshot(db, target)), content);
  assert.deepEqual(JSON.parse(store.read(db => local.exportSnapshot(db, scope))).records, []);
  const imported = await store.bytes();
  assert.equal(store.write(db => local.importSnapshot(db, target, content)).skipped, 7);
  assert.deepEqual(await store.bytes(), imported);
  assert.throws(() => store.write(db => local.addSource(db, target, 'duplicate', trashedSource)), /回收站/);
});

test('snapshot import blocks cross-scope ID collisions, partial sources, and independently imported sources', async t => {
  const origin = await fixture(t);
  const store = await fixture(t);
  origin.write(db => {
    local.add(db, scope, 'ordinary record');
    local.addSource(db, scope, fragments, sourceId);
  });
  const content = origin.read(db => local.exportSnapshot(db, scope));
  assert.equal(origin.read(db => local.importSnapshot(db, target, content, { preview: true })).conflicts, 3);
  store.write(db => {
    local.importSnapshot(db, target, content);
    const rows = JSON.parse(content).records;
    for (const row of rows.slice(0, 2)) db.prepare('DELETE FROM local_memories WHERE id=?').run(row.memoryId);
  });
  const original = await store.bytes();
  const preview = store.read(db => local.importSnapshot(db, target, content, { preview: true }));
  assert.equal(preview.added, 1);
  assert.equal(preview.conflicts, 2);
  assert.equal(preview.sourceConflicts, 1);
  assert.throws(() => store.write(db => local.importSnapshot(db, target, content)), { code: 'LOCAL_IMPORT_CONFLICT' });
  assert.deepEqual(await store.bytes(), original);
  store.write(db => {
    local.deleteSource(db, target, sourceId);
    local.addSource(db, target, fragments, sourceId);
    local.changeTrash(db, target, 'trash', { sourceId });
  });
  assert.equal(store.read(db => local.importSnapshot(db, target, content, { preview: true })).sourceConflicts, 1);
  assert.throws(() => store.write(db => local.importSnapshot(db, target, content)), { code: 'LOCAL_IMPORT_CONFLICT' });
  assert.equal(store.read(db => local.list(db, target)).total, 0);
});

test('rejects tampered or incoherent snapshots and caps record count and encoded size', async t => {
  const store = await fixture(t);
  const content = store.write(db => {
    local.add(db, scope, 'record to validate');
    local.addSource(db, scope, fragments, sourceId);
    return local.exportSnapshot(db, scope);
  });
  const original = await store.bytes();
  const apply = data => store.write(db => local.importSnapshot(db, target, data));
  assert.throws(() => apply(content.replace('record to validate', 'changed text')), /校验/);
  for (const edit of [
    snapshot => { snapshot.library = 'injected'; },
    snapshot => { snapshot.records[0].scope = 'injected'; },
    snapshot => { snapshot.records[0].createdAt = -1; },
    snapshot => { snapshot.records[0].kind = 'knowledge'; },
    snapshot => { snapshot.records[2].deletedAt = 1; },
    snapshot => { snapshot.records.push(snapshot.records[0]); },
    snapshot => { snapshot.records = Array(10001).fill(snapshot.records[0]); },
  ]) {
    const snapshot = JSON.parse(content);
    edit(snapshot);
    assert.throws(() => apply(signed(snapshot)));
  }
  assert.throws(() => apply(' '.repeat(10 * 1024 * 1024 + 1)), /10 MiB/);
  assert.deepEqual(await store.bytes(), original);
  store.write(db => local.addBatch(db, target, Array(450).fill({ kind: 'text', text: '\u0001'.repeat(4000) })));
  assert.throws(() => store.read(db => local.exportSnapshot(db, target)), /10 MiB/);
});

test('legacy backups preserve IDs and kinds and enforce local limits before writing', async t => {
  const store = await fixture(t);
  const records = [
    { kind: 'text', memoryId: 'legacy_text-1', text: 'legacy text' },
    { kind: 'preference', memoryId: 'legacy_preference-1', text: 'legacy preference' },
  ];
  const legacy = backup.encodeBackup(records, { user: 'legacy metadata' });
  assert.equal(store.read(db => local.importSnapshot(db, scope, legacy, { preview: true })).format, 'legacy');
  assert.equal(store.write(db => local.importSnapshot(db, scope, legacy)).added, 2);
  assert.equal(store.read(version), 1);
  for (const { kind, memoryId, text } of records) assert.equal(store.read(db => local.get(db, scope, memoryId, kind)).text, text);
  assert.equal(store.write(db => local.importSnapshot(db, scope, legacy)).skipped, 2);
  const original = await store.bytes();
  for (const invalid of [
    { kind: 'text', memoryId: 'too_long', text: 'a'.repeat(4001) },
    { kind: 'preference', memoryId: 'legacy_text-1', text: 'duplicate ID' },
  ]) {
    assert.throws(() => store.write(db => local.importSnapshot(db, target, backup.encodeBackup([records[0], invalid], {}))));
  }
  assert.deepEqual(await store.bytes(), original);
});

test('an unclassified trash snapshot upgrades only to v2', async t => {
  const origin = await fixture(t);
  const store = await fixture(t);
  const content = origin.write(db => {
    const memoryId = local.add(db, scope, 'plain trash example');
    local.changeTrash(db, scope, 'trash', { memoryId });
    return local.exportSnapshot(db, scope);
  });
  store.write(db => local.importSnapshot(db, target, content));
  assert.equal(store.read(version), 2);
  assert.equal(store.read(db => local.exportSnapshot(db, target)), content);
});

test('snapshot v2 preserves correction edges, trashed history and missing-successor tombstones', async t => {
  const origin = await fixture(t);
  const destination = await fixture(t);
  const [old, fixed, latest] = origin.write(db => {
    const old = local.add(db, scope, 'old correction fact');
    const fixed = local.feedback(db, scope, old, 'middle correction fact').memoryId;
    const latest = local.feedback(db, scope, fixed, 'latest correction fact').memoryId;
    local.changeTrash(db, scope, 'trash', { memoryId: old });
    local.deleteMemory(db, scope, latest);
    return [old, fixed, latest];
  });
  const content = origin.read(db => local.exportSnapshot(db, scope));
  const snapshot = JSON.parse(content);
  assert.equal(snapshot.version, 2);
  assert.equal(snapshot.records.length, 2);
  assert.deepEqual(snapshot.supersessions.toSorted((a, b) => a.memoryId.localeCompare(b.memoryId)), [
    { memoryId: old, supersededBy: fixed }, { memoryId: fixed, supersededBy: latest },
  ].toSorted((a, b) => a.memoryId.localeCompare(b.memoryId)));
  const before = await destination.bytes();
  assert.equal(destination.read(db => local.importSnapshot(db, target, content, { preview: true })).supersessions, 2);
  assert.deepEqual(await destination.bytes(), before);
  assert.equal(destination.write(db => local.importSnapshot(db, target, content)).added, 2);
  assert.equal(destination.read(version), 4);
  assert.equal(destination.read(db => local.list(db, target)).total, 0);
  assert.equal(destination.read(db => local.get(db, target, fixed)).supersededBy, latest);
  destination.write(db => local.changeTrash(db, target, 'restore', { memoryId: old }));
  assert.deepEqual(destination.read(db => local.search(db, target, 'correction')).memories, []);
  assert.equal(destination.read(db => local.list(db, target, { includeSuperseded: true })).total, 2);
  assert.equal(destination.read(db => local.get(db, target, old)).supersededBy, fixed);
  assert.throws(() => destination.write(db => local.feedback(db, target, fixed, 'stale correction')), /已被纠正/);
});

test('snapshot v2 authenticates edges and rejects cycles and cross-scope edge identity collisions', async t => {
  const origin = await fixture(t);
  const destination = await fixture(t);
  origin.write(db => {
    const old = local.add(db, scope, 'first fact');
    local.feedback(db, scope, old, 'second fact');
  });
  const content = origin.read(db => local.exportSnapshot(db, scope));
  const changed = JSON.parse(content);
  changed.supersessions[0].supersededBy = 'unrelated-id';
  assert.throws(() => destination.write(db => local.importSnapshot(db, target, JSON.stringify(changed))), /校验/);
  const cyclic = JSON.parse(content);
  cyclic.supersessions.push({ memoryId: cyclic.supersessions[0].supersededBy, supersededBy: cyclic.supersessions[0].memoryId });
  cyclic.sha256 = createHash('sha256').update(JSON.stringify({ records: cyclic.records, supersessions: cyclic.supersessions })).digest('hex');
  assert.throws(() => destination.write(db => local.importSnapshot(db, target, JSON.stringify(cyclic))), /循环/);
  const before = await destination.bytes();
  assert.throws(() => origin.write(db => local.importSnapshot(db, target, content)), { code: 'LOCAL_IMPORT_CONFLICT' });
  assert.deepEqual(await destination.bytes(), before);
});
