import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createManager } from '../memos-manager.mjs';

async function fixture(run, { installed = true, runChild } = {}) {
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-manager-start-'));
  const dataDir = join(root, 'data');
  const pluginDir = join(root, 'plugin');
  const commands = [];
  await mkdir(join(pluginDir, 'node_modules/@memtensor/memos-local-plugin'), { recursive: true });
  await writeFile(join(pluginDir, 'skill-engine.mjs'), '// Process boundary is mocked.\n');
  for (const name of ['package-lock.json', 'prepare-engine.mjs', 'skill-governance.mjs', 'skill-recovery.mjs', 'engine-source.json']) {
    await copyFile(new URL('../' + name, import.meta.url), join(pluginDir, name));
  }
  if (installed) await writeFile(join(pluginDir, 'node_modules/@memtensor/memos-local-plugin/package.json'), '{}');
  const manager = await createManager({ dataDir, pluginDir, npmCli: null, spawn(file, args, options) {
    const child = new EventEmitter();
    commands.push({ file, args, options, child });
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { setImmediate(() => child.emit('close', 0)); return true; };
    if (file === 'git' && args[0] === '--version') setImmediate(() => child.emit('close', 0));
    else if (runChild) setImmediate(() => {
      Promise.resolve().then(() => runChild(file, args)).then(result => {
        if (result?.output) child.stdout.write(result.output);
        child.emit('close', result?.code ?? 0);
      }, error => child.emit('error', error));
    });
    return child;
  } });
  try {
    const { port } = await manager.listen(0);
    const token = (await readFile(join(dataDir, 'manager/token'), 'utf8')).trim();
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const call = async (action, args = { service: 'skill' }) => {
      const response = await fetch(`http://127.0.0.1:${port}/v1/manage`, {
        method: 'POST', headers, body: JSON.stringify({ action, args }),
      });
      return { status: response.status, body: await response.json() };
    };
    await run({ dataDir, managerPort: port, pluginDir, commands, call,
      save: settings => writeFile(join(dataDir, 'settings.json'), JSON.stringify(settings)),
    });
  } finally {
    await manager.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('manager skill-start honors saved model mode through authenticated HTTP', async (t) => {
  await t.test('host mode starts without YAML and rechecks the setting after stop', () => fixture(async ({ save, call, commands, pluginDir }) => {
    await save({ skillFollowModel: true, skillPort: 18986 });
    const started = await call('start');
    assert.equal(started.status, 200, JSON.stringify(started.body));
    assert.equal(started.body.result.owned, true);
    assert.deepEqual(commands[0].args, [join(pluginDir, 'skill-engine.mjs'), '18986']);
    assert.equal(commands[0].options.shell, false);
    assert.equal((await call('stop')).status, 200);
    await save({ skillFollowModel: false });
    assert.deepEqual(await call('start'), { status: 409, body: { error: 'skill_config_missing' } });
    assert.equal(commands.length, 1);
  }));
  await t.test('manual mode retains its existing YAML unchanged', () => fixture(async ({ dataDir, save, call }) => {
    const file = join(dataDir, 'skill-engine/config.yaml');
    const yaml = '# Existing user-managed model configuration\n';
    await writeFile(file, yaml);
    await save({ skillFollowModel: false });
    assert.equal((await call('start')).status, 200);
    assert.equal(await readFile(file, 'utf8'), yaml);
  }));
  await t.test('missing settings do not implicitly opt into host mode', () => fixture(async ({ call, commands }) => {
    assert.deepEqual(await call('start'), { status: 409, body: { error: 'skill_config_missing' } });
    assert.equal(commands.length, 0);
  }));
  await t.test('a string does not enable host mode', () => fixture(async ({ save, call, commands }) => {
    await save({ skillFollowModel: 'true' });
    assert.deepEqual(await call('start'), { status: 409, body: { error: 'skill_config_missing' } });
    assert.equal(commands.length, 0);
  }));
  for (const text of ['{', 'null', '[]']) await t.test('invalid settings are rejected: ' + text, () => fixture(async ({ dataDir, call, commands }) => {
    await writeFile(join(dataDir, 'settings.json'), text);
    assert.deepEqual(await call('start'), { status: 409, body: { error: 'invalid_settings' } });
    assert.equal(commands.length, 0);
  }));
  await t.test('oversized settings are refused before spawning', () => fixture(async ({ dataDir, call, commands }) => {
    await writeFile(join(dataDir, 'settings.json'), ' '.repeat(64 * 1024 + 1));
    assert.deepEqual(await call('start'), { status: 409, body: { error: 'invalid_local_file' } });
    assert.equal(commands.length, 0);
  }));
  await t.test('host mode still requires installed dependencies', () => fixture(async ({ save, call, commands }) => {
    await save({ skillFollowModel: true });
    assert.deepEqual(await call('start'), { status: 409, body: { error: 'skill_dependency_missing' } });
    assert.equal(commands.length, 0);
  }, { installed: false }));
  await t.test('host mode validates the configured port', () => fixture(async ({ save, call, commands }) => {
    await save({ skillFollowModel: true, skillPort: -1 });
    assert.deepEqual(await call('start'), { status: 400, body: { error: 'invalid_port' } });
    assert.equal(commands.length, 0);
  }));
});

test('duplicate component installs share a job while a conflicting start is blocked', () => fixture(async ({ save, call, commands }) => {
  await save({ skillFollowModel: true });
  const install = () => call('install', { component: 'documents' });
  const first = await install();
  const repeated = await install();
  assert.equal(first.status, 200);
  assert.equal(repeated.status, 200);
  assert.equal(repeated.body.result.jobId, first.body.result.jobId);
  assert.deepEqual(await call('start'), { status: 409, body: { error: 'manager_busy' } });
  const status = (await call('status', {})).body.result;
  assert.equal(status.jobs.length, 1);
  assert.equal(status.jobs[0].status, 'running');
  let python;
  for (let attempt = 0; attempt < 200 && !python; attempt++) {
    python = commands.find(({ args }) => args.includes('venv'));
    if (!python) await new Promise(done => setTimeout(done, 10));
  }
  assert.ok(python);
  assert.equal(commands.filter(({ args }) => args.includes('venv')).length, 1);
  python.child.emit('close', 1);
  assert.equal((await call('status', {})).body.result.jobs[0].status, 'failed');
  assert.equal((await call('start')).status, 200);
}, { runChild(file, args) {
  if (args.includes('venv')) return new Promise(() => {});
  return { code: file === 'python' && args.includes('-c') ? 0 : 1 };
} }));

test('manager exposes REST state while preserving existing skill status and refusing arbitrary input', () => fixture(async ({ call }) => {
  assert.equal((await call('status', {})).body.result.services.skill.state, 'stopped');
  const status = (await call('rest_status', {})).body.result;
  assert.equal(status.state, 'not_started');
  assert.equal(status.configured, false);
  assert.equal(status.port, 8000);
  assert.deepEqual(await call('install', { component: 'rest', path: '/not-allowed' }), { status: 400, body: { error: 'invalid_arguments' } });
  assert.deepEqual(await call('start', { service: 'rest' }), { status: 409, body: { error: 'rest_configuration_changed' } });
}));

test('REST panel authorizes only the pinned local Compose project and checks health separately', async () => {
  const commit = '3a16e5fe3048a209f722806f4123fa2e533588fd';
  let containers = '';
  let dockerHost = 'npipe:////./pipe/dockerDesktopLinuxEngine';
  let sourceModified = false;
  await fixture(async ({ dataDir, managerPort, commands, call }) => {
    const dir = join(dataDir, 'manager');
    const envFile = join(dir, 'rest.env');
    const stopped = 'memos|exited|\nneo4j|exited|\nqdrant|exited|\nredis|exited|';
    const changeHealth = health => { containers = 'memos|running|' + health + '\nneo4j|running|healthy\nqdrant|running|\nredis|running|'; };
    const status = async () => (await call('rest_status', {})).body.result;
    const compose = command => commands.filter(item => item.file === 'docker' && item.args.includes(command));
    async function completed(result, expectedStatus, error) {
      for (let i = 0; i < 40; i++) {
        const job = (await call('status', {})).body.result.jobs.find(item => item.id === result.jobId);
        if (['succeeded', 'failed'].includes(job?.status)) {
          assert.equal(job.status, expectedStatus, JSON.stringify(job));
          assert.equal(job.error, error);
          assert.equal(Object.hasOwn(job, 'revision'), false);
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.fail('REST job did not settle');
    }
    await withPanel(dataDir, managerPort, async ({ manage }) => {
      await assert.rejects(manage('install', { component: 'rest' }), /确认/);
      const installed = await manage('install', { component: 'rest', confirmed: true });
      await completed(installed, 'succeeded');
      assert.equal((await status()).installed, true);
      assert.equal((await status()).configured, false);
      assert.ok(commands.some(item => item.args.includes(commit) && item.args.includes('--detach')));
      await writeFile(envFile, 'NEO4J_PASSWORD=' + 'synthetic-fixture-only\n');
      const review = await status();
      assert.equal(JSON.stringify(review).includes('synthetic-fixture-only'), false);
      await assert.rejects(manage('start', { service: 'rest', revision: review.revision }), /确认/);
      await writeFile(envFile, 'NEO4J_PASSWORD=' + 'updated-fixture-only\n');
      const start = async revision => manage('start', { service: 'rest', revision, confirmed: true });
      await completed(await start(review.revision), 'failed', 'rest_configuration_changed');
      sourceModified = true;
      await completed(await start((await status()).revision), 'failed', 'rest_source_modified');
      sourceModified = false;
      dockerHost = 'tcp://docker.invalid:2375';
      await completed(await start((await status()).revision), 'failed', 'rest_docker_not_local');
      assert.equal(compose('up').length, 0);
      dockerHost = 'npipe:////./pipe/dockerDesktopLinuxEngine';
      changeHealth('starting');
      await completed(await start((await status()).revision), 'succeeded');
      assert.equal((await status()).state, 'degraded');
      changeHealth('healthy');
      assert.equal((await status()).state, 'healthy');
      const spec = JSON.parse(await readFile(join(dir, 'compose.json'), 'utf8'));
      assert.deepEqual(spec.services.memos.ports, ['127.0.0.1:8000:8000']);
      assert.equal(Object.values(spec.services).filter(service => service.ports).length, 1);
      assert.ok(spec.volumes.state && spec.volumes.qdrant);
      assert.equal(compose('up').length, 1);
      const up = compose('up')[0];
      assert.equal(up.options.shell, false);
      assert.ok(up.args.includes('--host') && up.args.includes(dockerHost));
      containers = stopped;
      await rm(envFile);
      await completed(await manage('stop', { service: 'rest', confirmed: true }), 'succeeded');
      assert.equal((await status()).state, 'stopped');
      const stop = compose('stop')[0];
      const project = command => command.args[command.args.indexOf('--project-name') + 1];
      assert.equal(project(up), project(stop));
      assert.equal(stop.args.some(arg => ['down', '-v', '--volumes'].includes(arg)), false);
      assert.equal(stop.args.includes(envFile), false);
    });
  }, { async runChild(file, args) {
    if (file === 'git') {
      if (args.includes('checkout')) {
        const repo = args[args.indexOf('-C') + 1];
        await mkdir(join(repo, 'docker'), { recursive: true });
        for (const name of ['Dockerfile', 'docker-compose.yml']) await writeFile(join(repo, 'docker', name), 'synthetic source');
      }
      if (args.includes('rev-parse')) return { output: commit + '\n' };
      if (args.includes('--porcelain') && sourceModified) return { output: ' M docker/Dockerfile\n' };
      return {};
    }
    if (args[0] === 'context') return { output: dockerHost + '\n' };
    return args.includes('ps') ? { output: containers } : {};
  } });
});

async function withPanel(dataDir, managerPort, run) {
  const settings = { localMemoryPath: dataDir, managerPort };
  globalThis.pi = {
    plugin: { getSettings: async () => settings, getDataPath: async () => dataDir },
    session: { getActive: async () => null },
    agent: { unregisterTool: async () => {} },
    net: { getCapabilities: async () => ({ fetchRedirectModes: ['error'] }), async fetch(options) {
      if (!managerPort) throw new Error('External manager intentionally unavailable');
      const response = await fetch(options.url, { method: options.method, headers: options.headers, body: options.body,
        redirect: options.redirect, signal: AbortSignal.timeout(options.timeoutMs) });
      return { status: response.status, bodyText: await response.text() };
    } },
  };
  const plugin = createRequire(import.meta.url)('../main.js');
  const snapshot = () => plugin.onPanelInvoke('memos.bootstrap');
  const current = await snapshot();
  const manage = (action, args = {}) => plugin.onPanelInvoke('memos.manage', {
    action, expectedSessionId: null, expectedRevision: current.revision, ...args,
  });
  try { await run({ manage, snapshot, unload: plugin.onUnload }); }
  finally { await plugin.onUnload(); delete globalThis.pi; }
}

test('panel starts a local manager on demand, retries initialization and closes it on unload', async () => {
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-panel-manager-'));
  const dataDir = join(root, 'plugins/data/local.memos');
  const token = join(dataDir, 'manager/token');
  try {
    await mkdir(join(dataDir, 'manager'), { recursive: true });
    await withPanel(dataDir, undefined, async ({ manage, unload }) => {
      assert.equal((await manage('status')).status, 'unreachable');
      await assert.rejects(readFile(token), { code: 'ENOENT' });
      await assert.rejects(manage('manager_start', { port: 18808 }), /本地版本仅管理/);
      await writeFile(token, 'invalid fixture');
      await assert.rejects(manage('manager_start'), /令牌无效/);
      assert.equal(await readFile(token, 'utf8'), 'invalid fixture');
      await rm(token);
      const [first, second] = await Promise.all([manage('manager_start'), manage('manager_start')]);
      assert.equal(first, second);
      assert.equal(first.services.skill.state, 'stopped');
      assert.equal(first.learningChanged, false);
      assert.equal((await manage('config_get')).secretsReturned, false);
      await assert.rejects(manage('start', { service: 'skill' }), /确认/);
      await unload();
      assert.equal((await manage('status')).status, 'unreachable');
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('panel reuses an authenticated external manager and leaves it running on unload', async () => {
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-external-manager-'));
  const dataDir = join(root, 'plugins/data/local.memos');
  const external = await createManager({ dataDir, execPath: null });
  try {
    const { port } = await external.listen(0);
    await withPanel(dataDir, port, async ({ manage, unload }) => {
      assert.equal((await manage('manager_start')).dependencies.node, false);
      await unload();
      assert.equal(external.server.listening, true);
      assert.equal((await manage('status')).dependencies.node, false);
    });
  } finally { await external.close(); await rm(root, { recursive: true, force: true }); }
});

async function finishedJob(call) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const job = (await call('status', {})).body.result.jobs.at(-1);
    if (job && job.status !== 'running') return job;
    await new Promise(done => setTimeout(done, 10));
  }
  throw new Error('install job did not finish');
}

test('document installs use a discovered interpreter when python is the store stub', async () => {
  const python = join('C:', 'real-python', 'python.exe');
  await fixture(async ({ call, commands, dataDir }) => {
    const documentPython = join(dataDir, 'manager', 'document-python', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    await mkdir(dirname(documentPython), { recursive: true });
    await writeFile(documentPython, '');
    assert.equal((await call('install', { component: 'documents' })).status, 200);
    const job = await finishedJob(call);
    assert.equal(job.status, 'succeeded', JSON.stringify(job));
    const venv = commands.filter(({ args }) => args.includes('venv'));
    assert.equal(venv.length, 1);
    assert.equal(venv[0].file, python);
    assert.ok(commands.some(({ file, args }) => file === 'uv' && args.join(' ') === 'python find'));
  }, { runChild(file, args) {
    if (file === 'uv' && args.join(' ') === 'python find') return { code: 0, output: python + '\n' };
    return { code: file === python || file.includes('document-python') ? 0 : 1 };
  } });
});

test('document installs report a missing interpreter instead of a venv failure', async () => {
  await fixture(async ({ call }) => {
    assert.equal((await call('install', { component: 'documents' })).status, 200);
    const job = await finishedJob(call);
    assert.equal(job.status, 'failed');
    assert.equal(job.error, 'python_not_found');
  }, { runChild() { return { code: 1 }; } });
});
