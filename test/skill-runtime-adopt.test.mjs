import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { adoptSkillRuntime, findReusableSkillRuntime, installedSkillRuntime, nodeRuntimeId, skillRuntimePath } from '../skill-runtime.mjs';

const imports = [
  "export const loadEngine = () => import('@memtensor/memos-local-plugin');",
  "export const loadTransformers = () => import('@huggingface/transformers');",
  '',
].join('\n');

async function fixture(t) {
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? process.cwd(), 'memos-runtime-adopt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pluginDir = join(root, 'plugin'), skillDir = join(root, 'skill');
  await mkdir(join(pluginDir, 'vendor'), { recursive: true });
  const artifact = Buffer.from('pinned engine artifact');
  await writeFile(join(pluginDir, 'vendor', 'engine.tgz'), artifact);
  await writeFile(join(pluginDir, 'engine-source.json'), JSON.stringify({
    artifact: 'vendor/engine.tgz', artifactBytes: artifact.length,
    artifactSha256: createHash('sha256').update(artifact).digest('hex'),
  }));
  await writeFile(join(pluginDir, 'package-lock.json'), JSON.stringify({ version: '0.0.0', packages: { '': { version: '0.0.0', dependencies: {} } } }));
  const expected = await skillRuntimePath(pluginDir, skillDir);
  const parent = join(skillDir, 'runtime');
  async function runtime(name, bytes) {
    const directory = join(parent, name);
    for (const name of ['node_modules/@memtensor/memos-local-plugin', 'node_modules/@huggingface/transformers', 'node_modules/yaml', 'node_modules/better-sqlite3']) {
      await mkdir(join(directory, name), { recursive: true });
      await writeFile(join(directory, name, 'package.json'), '{}');
    }
    await mkdir(join(directory, 'vendor'), { recursive: true });
    await writeFile(join(directory, 'vendor', 'engine.tgz'), bytes ?? artifact);
    await copyFile(join(pluginDir, 'package-lock.json'), join(directory, 'package-lock.json'));
    await writeFile(join(directory, 'engine-imports.mjs'), imports);
    return directory;
  }
  return { root, pluginDir, skillDir, expected, parent, runtime };
}

test('a complete runtime from the same pinned artifact is reusable, a foreign one is not', async t => {
  const f = await fixture(t);
  const stale = await f.runtime(nodeRuntimeId + '-' + 'a'.repeat(24));
  const foreign = await f.runtime(nodeRuntimeId + '-' + 'b'.repeat(24), Buffer.from('other build'));
  assert.equal(await findReusableSkillRuntime(f.pluginDir, f.expected), stale);
  await rm(stale, { recursive: true, force: true });
  assert.equal(await findReusableSkillRuntime(f.pluginDir, f.expected), null);
  await rm(foreign, { recursive: true, force: true });
});

test('matching engine artifacts cannot substitute for the dependency lock', async t => {
  const f = await fixture(t);
  const different = await f.runtime(nodeRuntimeId + '-' + 'c'.repeat(24));
  const missing = await f.runtime(nodeRuntimeId + '-' + 'd'.repeat(24));
  const broken = await f.runtime(nodeRuntimeId + '-' + 'e'.repeat(24));
  const lockFile = join(different, 'package-lock.json');
  const lock = JSON.parse(await readFile(lockFile, 'utf8'));
  lock.packages['node_modules/yaml'] = { version: '0.0.1' };
  await writeFile(lockFile, JSON.stringify(lock));
  await rm(join(missing, 'package-lock.json'));
  await writeFile(join(broken, 'package-lock.json'), '{');
  assert.equal(await findReusableSkillRuntime(f.pluginDir, f.expected), null);
  assert.equal(await adoptSkillRuntime(f.pluginDir, f.expected, () => assert.fail('Incompatible dependency lock')), false);
});

test('adoption accepts an older release lock and publishes only prepared files', async t => {
  const f = await fixture(t);
  const name = nodeRuntimeId + '-' + 'f'.repeat(24);
  const stale = await f.runtime(name);
  const lockFile = join(stale, 'package-lock.json');
  const lock = JSON.parse(await readFile(lockFile, 'utf8'));
  lock.version = lock.packages[''].version = '0.0.1';
  await writeFile(lockFile, JSON.stringify(lock));
  const relative = 'node_modules/@memtensor/memos-local-plugin/prepared.mjs';
  assert.equal(await adoptSkillRuntime(f.pluginDir, f.expected, async (directory, apply) => {
    assert.equal(apply, true);
    assert.equal(await installedSkillRuntime(stale), true);
    assert.equal(await installedSkillRuntime(f.expected), false);
    await writeFile(join(directory, relative), 'prepared');
  }), true);
  assert.equal(await readFile(join(f.expected, relative), 'utf8'), 'prepared');
  await assert.rejects(readFile(join(stale, relative)), { code: 'ENOENT' });
  assert.deepEqual((await readdir(f.parent)).sort(), [name, f.expected.slice(f.parent.length + 1)].sort());
});

test('a partially patched runtime leaves the previous cache intact and can be retried', async t => {
  const f = await fixture(t);
  const name = nodeRuntimeId + '-' + '1'.repeat(24);
  const stale = await f.runtime(name);
  const relative = 'node_modules/@memtensor/memos-local-plugin/entry.js';
  await writeFile(join(stale, relative), 'old source');
  assert.equal(await adoptSkillRuntime(f.pluginDir, f.expected, async directory => {
    await writeFile(join(directory, relative), 'incomplete patch');
    throw new Error('patch anchors moved');
  }), false);
  assert.deepEqual(await readdir(f.parent), [name]);
  assert.equal(await readFile(join(stale, relative), 'utf8'), 'old source');
  assert.equal(await adoptSkillRuntime(f.pluginDir, f.expected, async directory => {
    assert.equal(await readFile(join(directory, relative), 'utf8'), 'old source');
  }), true);
});

test('concurrent adoption calls publish one complete runtime', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const stale = await f.runtime(nodeRuntimeId + '-' + '2'.repeat(24));
  const bothPrepared = Promise.withResolvers();
  let prepared = 0;
  const adopt = () => adoptSkillRuntime(f.pluginDir, f.expected, async directory => {
    await writeFile(join(directory, 'prepared'), 'ready');
    if (++prepared === 2) bothPrepared.resolve();
    await bothPrepared.promise;
  });
  assert.deepEqual(await Promise.all([adopt(), adopt()]), [true, true]);
  assert.equal(await readFile(join(f.expected, 'prepared'), 'utf8'), 'ready');
  assert.equal(await installedSkillRuntime(stale), true);
  assert.equal((await readdir(f.parent)).length, 2);
});

test('compatibility patch edits do not change the runtime directory', async t => {
  const f = await fixture(t);
  for (const name of ['prepare-engine.mjs', 'skill-governance.mjs', 'skill-recovery.mjs']) await writeFile(join(f.pluginDir, name), '// first');
  const first = await skillRuntimePath(f.pluginDir, f.skillDir);
  for (const name of ['prepare-engine.mjs', 'skill-governance.mjs', 'skill-recovery.mjs']) await writeFile(join(f.pluginDir, name), '// second');
  assert.equal(await skillRuntimePath(f.pluginDir, f.skillDir), first);
});
