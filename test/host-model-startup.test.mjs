import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, toNamespacedPath } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { prepareSkillStorage } from '../prepare-engine.mjs';
import { createManager } from '../memos-manager.mjs';
import { installSkillRuntime, installedSkillRuntime, skillRuntimePath } from '../skill-runtime.mjs';

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port;
  await new Promise((done) => server.close(done));
  return port;
}

test('real pinned engine starts in host mode without YAML and preserves existing manual YAML', { timeout: 240000 }, async (t) => {
  const engineRoot = process.env.MEMOS_TEST_ENGINE_ROOT;
  assert.ok(engineRoot);
  await prepareSkillStorage(engineRoot, true);
  for (const manual of [false, true]) await t.test(manual ? 'existing manual configuration' : 'no YAML configuration', async () => {
    const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-host-boot-'));
    const plugin = join(root, 'plugin');
    const dir = join(root, 'profile/plugins/data/local.memos');
    await mkdir(plugin); await mkdir(join(dir, 'skill-engine'), { recursive: true });
    await mkdir(join(plugin, 'vendor'));
    for (const file of ['skill-engine.mjs', 'skill-recall.mjs', 'skill-relevance.cjs', 'skill-recall-storage.mjs', 'skill-diagnostics.mjs', 'skill-governance.mjs', 'skill-governance-store.mjs', 'skill-embedding-maintenance.mjs', 'skill-recovery.mjs', 'skill-scope.cjs', 'engine-source.json', 'vendor/memos-local-3a16e5fe3048.tgz', 'host-model-queue.mjs', 'prepare-engine.mjs', 'skill-runtime.mjs', 'package.json', 'package-lock.json']) {
      await copyFile(fileURLToPath(new URL('../' + file, import.meta.url)), join(plugin, file));
    }
    if (manual) {
      const runtime = await skillRuntimePath(plugin, join(dir, 'skill-engine'));
      await assert.rejects(installSkillRuntime(plugin, runtime, async () => { throw new Error('interrupted'); }), /interrupted/);
      assert.deepEqual(await readdir(join(dir, 'skill-engine/runtime')), []);
      const legacy = join(root, 'legacy');
      await mkdir(legacy);
      const copiedAt = Date.now();
      await cp(join(engineRoot, 'node_modules'), join(legacy, 'node_modules'), { recursive: true, verbatimSymlinks: true });
      t.diagnostic('Legacy dependency fixture copied in ' + (Date.now() - copiedAt) + 'ms');
      const lockPath = join(legacy, 'package-lock.json');
      const lock = JSON.parse(await readFile(join(plugin, 'package-lock.json'), 'utf8'));
      lock.version = lock.packages[''].version = '0.15.2';
      const engine = lock.packages['node_modules/@memtensor/memos-local-plugin'];
      const compatible = engine.version;
      engine.version = '0.0.0';
      await writeFile(lockPath, JSON.stringify(lock));
      const manager = await createManager({ dataDir: dir, pluginDir: plugin, npmCli: null });
      try {
        assert.equal(await manager.reuseLegacySkillDependencies(legacy), false);
        assert.equal(await installedSkillRuntime(runtime), false);
        engine.version = compatible;
        await writeFile(lockPath, JSON.stringify(lock));
        const reusedAt = Date.now();
        assert.equal(await manager.reuseLegacySkillDependencies(legacy), true);
        t.diagnostic('Verified dependency reuse in ' + (Date.now() - reusedAt) + 'ms');
        assert.ok(await installedSkillRuntime(runtime));
        await rm(legacy, { recursive: true, force: true });
        lock.version = lock.packages[''].version = '99.0.0';
        await writeFile(join(plugin, 'package-lock.json'), JSON.stringify(lock));
        assert.equal(await skillRuntimePath(plugin, join(dir, 'skill-engine')), runtime);
        assert.equal((await manager.dispatch('status')).services.skill.installed, true);
        assert.deepEqual(await manager.dispatch('install', { component: 'skills' }), { status: 'succeeded', reused: true });
      } finally { await manager.close(); }
    } else {
      await symlink(join(engineRoot, 'node_modules'), join(plugin, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    }
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ skillFollowModel: true, skillLearning: true, skillLightweight: manual }));
    const yaml = 'llm:\n  provider: openai_compatible\n  model: manual-preserved\n  endpoint: http://127.0.0.1:1/v1/chat/completions\n  apiKey: fixture-not-a-host-credential\nembedding:\n  provider: local\n  model: Xenova/all-MiniLM-L6-v2\n';
    const config = join(dir, 'skill-engine/config.yaml');
    if (manual) await writeFile(config, yaml);
    const port = await freePort();
    const child = spawn(process.execPath, [join(plugin, 'skill-engine.mjs'), String(port)], {
      cwd: plugin, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PI_DESKTOP_DATA_DIR: join(root, 'profile'), HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HOME: join(root, 'cache') },
    });
    let log = ''; child.stdout.on('data', (data) => { log += data; }); child.stderr.on('data', (data) => { log += data; });
    const exited = once(child, 'exit');
    try {
      let token; let healthy = false;
      const deadline = Date.now() + 40000;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) throw new Error('Engine exited: ' + log.slice(-2000));
        token = (await readFile(join(dir, 'skill-engine/token'), 'utf8').catch(() => '')).trim();
        if (token) {
          const response = await fetch(`http://127.0.0.1:${port}/health`, { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(2000) }).catch(() => null);
          if (response?.ok) {
            const status = await response.json();
            assert.equal(status.modelMode, 'host');
            assert.equal(status.lightweight, manual);
            healthy = true;
            break;
          }
        }
        await sleep(100);
      }
      assert.ok(healthy, 'Engine did not start before deadline: ' + log.slice(-2000));
      const post = (path, body) => fetch(`http://127.0.0.1:${port}` + path, {
        method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      });
      const list = await post('/v1/skills', { scope: 'a'.repeat(64), action: 'list', args: {}, modelMode: 'host' });
      assert.equal(list.status, 200, log.slice(-2000));
      assert.deepEqual(await list.json(), { result: [] });
      if (!manual) {
        const requireEngine = createRequire(join(engineRoot, 'package.json'));
        const memos = await import(pathToFileURL(requireEngine.resolve('@memtensor/memos-local-plugin')));
        const scope = 'a'.repeat(64), data = join(dir, 'skill-engine/scopes', scope, 'data');
        await mkdir(data, { recursive: true });
        const file = join(data, 'memos.db');
        const db = memos.openDb({ filepath: toNamespacedPath(file), agent: 'pi-desktop' }); memos.runMigrations(db);
        db.raw.prepare(`INSERT INTO skills (id, owner_agent_kind, owner_profile_id, name, status, invocation_guide, eta, created_at, updated_at)
          VALUES ('sk_boot', 'pi-desktop', ?, 'Citrus startup reference', 'active', 'Keep fruit cool.', 0.9, ?, ?)`).run(scope, Date.now(), Date.now());
        db.close();
        const hash = async () => createHash('sha256').update(await readFile(file)).digest('hex');
        const before = await hash();
        assert.deepEqual(await readdir(data), ['memos.db']);
        const response = await post('/v1/skills', { protocolVersion: 2, scope, action: 'start', modelMode: 'host', args: {
          sessionId: 'synthetic-boot-session', turnKey: 'synthetic-boot-turn', ts: Date.now(), userText: 'Citrus',
        } });
        assert.equal(response.status, 200);
        const result = (await response.json()).result;
        assert.equal(result.recallMode, 'readonly_keyword'); assert.match(result.context, /sk_boot/);
        const topicResult = async userText => {
          const reply = await post('/v1/skills', { protocolVersion: 2, scope, action: 'recall', modelMode: 'host', args: {
            sessionId: 'synthetic-boot-session', turnKey: 'synthetic-boot-turn', ts: Date.now(), userText,
          } });
          assert.equal(reply.status, 200);
          return (await reply.json()).result;
        };
        assert.match((await topicResult('Citrus startup')).context, /sk_boot/);
        assert.equal((await topicResult('Citrus fonts')).context, '');
        assert.equal(result.episodeId, undefined); assert.equal(await hash(), before);
        assert.deepEqual(await readdir(data), ['memos.db']);
      }
      const models = await post('/v1/models', { action: 'next' }); assert.deepEqual(await models.json(), { result: null });
      assert.equal(await readFile(config, 'utf8').catch(() => null), manual ? yaml : null);
      assert.doesNotMatch(log, /not-a-host-credential/);
    } finally {
      if (child.exitCode === null) child.kill();
      await exited;
      await rm(root, { recursive: true, force: true });
    }
  });
});
