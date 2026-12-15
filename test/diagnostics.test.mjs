import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { createSkillServer } from '../skill-engine.mjs';

const entry = new URL('../main.js', import.meta.url);
const source = await readFile(entry, 'utf8');
const require = createRequire(entry);

test('local memory diagnosis is read-only, uses no network, and omits account data', async () => {
  const tools = new Map();
  const path = process.platform === 'win32' ? 'D:/invalid-memos-diagnostics-fixture' : '/invalid-memos-diagnostics-fixture';
  const sandbox = {
    module: { exports: {} }, require,
    pi: { plugin: { getSettings: async () => ({ userId: 'private-user', localMemoryPath: path }), getDataPath: async () => path },
      net: { fetch: async () => assert.fail('Unexpected network call') },
      session: { get: async ({ sessionId }) => ({ sessionId, projectId: 1, projectPath: path }) },
      agent: { registerTool: async tool => tools.set(tool.name, tool), unregisterTool: async () => {} } },
  };
  runInNewContext(source, sandbox, { filename: entry.pathname });
  await sandbox.module.exports.onLoad();
  try {
    const result = await tools.get('memory').execute({ action: 'status' }, { sessionId: 'fixture' });
    assert.equal(result.scope.userConfigured, true);
    assert.equal(result.scope.projectAvailable, true);
    assert.equal(result.storage.status, 'directory_missing');
    assert.doesNotMatch(JSON.stringify(result), /private-user/);
  } finally { await sandbox.module.exports.onUnload(); }
});

test('skill health authenticates, rejects browser origins and never opens a scope', async () => {
  const token = 'e'.repeat(64);
  let opened = 0;
  const { server, close } = createSkillServer({ token, openEngine: async () => { opened++; throw new Error('Must not open'); } });
  try {
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    const url = 'http://127.0.0.1:' + server.address().port + '/health';
    for (const headers of [{}, { Authorization: 'Bearer wrong' }, { Authorization: 'Bearer ' + token, Origin: 'http://localhost' }]) {
      const response = await fetch(url, { headers });
      assert.equal(response.status, 401);
      await response.body.cancel();
    }
    const response = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok", service: "pi-desktop-memos-skills", protocolVersion: 2, modelMode: "manual", lightweight: false, contextualRecall: true });
    assert.equal(opened, 0);
  } finally {
    await close();
  }
});

test('diagnostic reads fail closed without a provider and validate before any engine or model invocation', async () => {
  const token = 'f'.repeat(64);
  let opened = 0, queued = 0;
  const { server, close } = createSkillServer({ token,
    openEngine: async () => { opened++; throw new Error('Unexpected bootstrap'); },
    modelQueue: { run: () => { queued++; throw new Error('Unexpected model'); }, close() {} },
  });
  try {
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    const url = 'http://127.0.0.1:' + server.address().port + '/v1/skills';
    const request = (action, args, headers = {}) => fetch(url, {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ scope: 'a'.repeat(64), action, args }),
    });
    const unavailable = await request('diagnostics', {});
    assert.equal(unavailable.status, 503);
    assert.match((await unavailable.json()).error, /Read-only diagnostics provider unavailable/);
    for (const [action, args] of [['episodes', { page: 0 }], ['timeline', {}], ['events', { sinceId: '1' }], ['policies', []]]) {
      const response = await request(action, args);
      assert.equal(response.status, 400);
      await response.json();
    }
    const origin = await request('diagnostics', {}, { Origin: 'http://localhost' });
    assert.equal(origin.status, 401);
    await origin.json();
    assert.equal(opened, 0);
    assert.equal(queued, 0);
  } finally { await close(); }
});
