import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';

const require = createRequire(import.meta.url);

test('composer switch reports independently running services and rolls back a failed local start', async t => {
  const dataDir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-service-switch-'));
  const settings = { skillPort: 18900, managerPort: 18901, skillFollowModel: true, localMemoryPath: dataDir };
  await writeFile(join(dataDir, 'settings.json'), JSON.stringify(settings));
  for (const dir of ['manager', 'skill-engine']) {
    await mkdir(join(dataDir, dir));
    await writeFile(join(dataDir, dir, 'token'), 'a'.repeat(64));
  }

  let externalSkill = false;
  let externalManager = false;
  let opens = 0;
  let toasts = 0;
  const reply = (value, status = 200) => ({ status, bodyText: JSON.stringify(value) });
  globalThis.pi = {
    plugin: { getDataPath: async () => dataDir, getSettings: async () => settings },
    session: { getActive: async () => null },
    agent: { unregisterTool: async () => {} },
    ui: { openPanel: async () => { opens++; }, showToast: async () => { toasts++; } },
    net: {
      getCapabilities: async () => ({ fetchRedirectModes: ['error'] }),
      fetch: async request => {
        assert.equal(request.headers.Authorization, 'Bearer ' + 'a'.repeat(64));
        assert.equal(request.redirect, 'error');
        if (request.url === 'http://127.0.0.1:18900/health') {
          assert.equal(request.method, 'GET');
          assert.equal(request.body, undefined);
          return externalSkill ? reply({ status: 'ok', service: 'pi-desktop-memos-skills', protocolVersion: 2 }) : reply({}, 503);
        }
        assert.equal(request.url, 'http://127.0.0.1:18901/v1/manage');
        assert.equal(request.method, 'POST');
        assert.equal(JSON.parse(request.body).action, 'status');
        return externalManager ? reply({ result: { services: {} } }) : reply({}, 503);
      },
    },
  };
  const plugin = require('../main.js');
  t.after(async () => {
    await plugin.onUnload();
    delete globalThis.pi;
    await rm(dataDir, { recursive: true, force: true });
  });
  const call = args => plugin.onRendererCall('serviceSwitch', args);
  const settled = async () => {
    for (let attempt = 0; attempt < 150; attempt++) {
      const status = await call({});
      if (!status.transition) return status;
      await wait(20);
    }
    assert.fail('switch did not settle');
  };
  await assert.rejects(plugin.onRendererCall('quickLaunch'), /开关操作/);
  await assert.rejects(call({ enabled: 'yes' }), /开关操作/);
  await assert.rejects(call({ enabled: true, service: 'rest' }), /开关操作/);
  assert.deepEqual(await call({}), { enabled: false, ready: false, external: false, transition: null, error: null });

  externalSkill = true;
  assert.equal((await call({})).external, true);
  await call({ enabled: true });
  assert.match((await settled()).error, /独立进程/);
  externalSkill = false;
  externalManager = true;
  await call({ enabled: true });
  assert.match((await settled()).error, /管理器由独立进程/);

  externalManager = false;
  assert.deepEqual(await call({ enabled: true }), { accepted: true });
  await call({ enabled: true });
  const failed = await settled();
  assert.equal(failed.enabled, false);
  assert.match(failed.error, /请先安装技能依赖/);
  assert.equal((await plugin.onPanelInvoke('memos.bootstrap')).manager.status, 'unreachable');
  await call({ enabled: false });
  assert.deepEqual(await settled(), { enabled: false, ready: false, external: false, transition: null, error: null });
  assert.equal(opens, 0);
  assert.equal(toasts, 3);
});
