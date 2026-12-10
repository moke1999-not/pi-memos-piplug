import assert from 'node:assert/strict';
import { lstat, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import connections from '../model-connections.cjs';

const { publicModelConnection, saveModelConnection, selectedModelConnection, listModelChoices, requestModelJson } = connections;
const endpoint = 'https://models.example.test/provider/v1';
const key = ['dummy', 'value', 'for', 'unit', 'tests'].join('-');
const vision = { endpoint, model: 'vendor/vision-preview:1', apiKey: key, expectedRevision: '' };
const configName = 'model-connection-vision.json';
const changed = { code: 'CONNECTION_CHANGED' };
const capabilities = { fetchRedirectModes: ['error'], binaryResponseBody: true, maxResponseBodyBytes: 32 * 1024 };
const reply = (data, status = 200) => ({ status, bodyBase64: Buffer.from(JSON.stringify(data)).toString('base64') });

async function fixture(t) {
  assert.ok(process.env.PI_SCRATCH_DIR, 'Set PI_SCRATCH_DIR to a scratch directory for model connection tests.');
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-model-connections-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const pi = { plugin: { getDataPath: async () => dir }, net: {
    getCapabilities: async () => capabilities,
    fetch: async (request) => { calls.push(request); return reply({}); },
  } };
  return { dir, pi, calls };
}

async function savedVision(pi) {
  const { revision } = await saveModelConnection(pi, 'vision', vision);
  return selectedModelConnection(pi, 'vision', revision);
}

function hidesProviderDetails(error) {
  assert.equal(error.message.includes(key), false);
  assert.doesNotMatch(error.message, /fixture provider detail/);
  return true;
}

test('public config omits API keys and private configs are saved independently for each kind', async (t) => {
  const { dir, pi, calls } = await fixture(t);
  const empty = { endpoint: '', model: '', revision: '', apiKeyConfigured: false };
  assert.deepEqual(await publicModelConnection(pi, 'vision'), empty);
  await assert.rejects(selectedModelConnection(pi, 'vision', ''), /保存模型连接/);
  const saved = await saveModelConnection(pi, 'vision', { ...vision, endpoint: 'HTTPS://MODELS.EXAMPLE.TEST/provider/v1/' });
  assert.match(saved.revision, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(saved, { endpoint, model: vision.model, revision: saved.revision, apiKeyConfigured: true });
  assert.deepEqual(await publicModelConnection(pi, 'vision'), saved);
  assert.deepEqual(await publicModelConnection(pi, 'embedding'), empty);
  const config = { endpoint, model: vision.model, apiKey: key, revision: saved.revision };
  assert.deepEqual(await selectedModelConnection(pi, 'vision', saved.revision), config);
  const path = join(dir, configName);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), config);
  if (process.platform !== 'win32') assert.equal((await lstat(path)).mode & 0o777, 0o600);
  const embedding = await saveModelConnection(pi, 'embedding', { endpoint: 'http://127.0.0.1:00443/v1/', model: 'embed', expectedRevision: '' });
  assert.equal(embedding.endpoint, 'http://127.0.0.1:443/v1');
  assert.equal(embedding.apiKeyConfigured, false);
  assert.deepEqual(await publicModelConnection(pi, 'vision'), saved);
  assert.deepEqual((await readdir(dir)).sort(), ['model-connection-embedding.json', configName]);
  assert.equal(calls.length, 0);
});

test('endpoint validation rejects noncanonical HTTP origins and unsafe HTTPS bases', async (t) => {
  const { dir, pi } = await fixture(t);
  const invalid = [
    'http://127.0.0.1/v1', 'http://127.0.0.1:0/v1', 'http://127.0.0.1:65536/v1',
    'http://127.0.0.2:8000', 'http://localhost:8000', 'http://127.1:8000',
    'http://0x7f000001:8000', 'http://[::1]:8000', 'HTTP://127.0.0.1:8000',
    'http://127.0.0.1:80@other.example.test/v1', 'http://127.0.0.1:8000/v1?other=1',
    'https://@models.example.test/v1', 'https:///models.example.test/v1',
    'https://models.example.test/v1#x', 'https://models.example.test/v1/%2e%2e/other',
    'https://models.example.test/v1%2fother', 'https://metadata.google.internal/v1',
  ];
  for (const value of invalid) {
    await assert.rejects(saveModelConnection(pi, 'vision', { ...vision, endpoint: value }), /基础地址/, value);
  }
  await assert.rejects(saveModelConnection(pi, 'vision', { ...vision, apiKey: `${key}\r\nX-Injected: x` }), hidesProviderDetails);
  await assert.rejects(saveModelConnection(pi, 'vision', { ...vision, model: 'two words' }), /模型 ID/);
  await assert.rejects(publicModelConnection(pi, 'constructor'), /类型/);
  assert.deepEqual(await readdir(dir), []);
});

test('save retains a blank key only for the same canonical endpoint and uses a new revision each time', async (t) => {
  const { pi } = await fixture(t);
  const first = await savedVision(pi);
  const same = await saveModelConnection(pi, 'vision', { ...vision, endpoint: `${endpoint}/`, apiKey: '', expectedRevision: first.revision });
  assert.notEqual(same.revision, first.revision);
  assert.equal((await selectedModelConnection(pi, 'vision', same.revision)).apiKey, key);
  await assert.rejects(selectedModelConnection(pi, 'vision', first.revision), changed);
  await assert.rejects(saveModelConnection(pi, 'vision', vision), changed);
  const moved = await saveModelConnection(pi, 'vision', { endpoint: `${endpoint}/other`, model: vision.model, expectedRevision: same.revision });
  assert.equal(moved.apiKeyConfigured, false);
  const added = await saveModelConnection(pi, 'vision', { ...vision, expectedRevision: moved.revision });
  const cleared = await saveModelConnection(pi, 'vision', { ...vision, clearApiKey: true, expectedRevision: added.revision });
  assert.equal(cleared.apiKeyConfigured, false);
  assert.equal((await selectedModelConnection(pi, 'vision', cleared.revision)).apiKey, '');
});

test('concurrent saves from one revision allow one writer', async (t) => {
  const { pi } = await fixture(t);
  const outcomes = await Promise.allSettled([
    saveModelConnection(pi, 'vision', vision),
    saveModelConnection(pi, 'vision', { ...vision, model: 'other' }),
  ]);
  const [successful] = outcomes.filter(result => result.status === 'fulfilled');
  const failures = outcomes.filter(result => result.status === 'rejected');
  assert.equal(failures.length, 1);
  assert.equal(failures[0].reason.code, changed.code);
  assert.deepEqual(await publicModelConnection(pi, 'vision'), successful.value);
});

test('config reads fail closed on invalid JSON, invalid UTF-8, or oversized files', async (t) => {
  const { dir, pi, calls } = await fixture(t);
  const path = join(dir, configName);
  for (const content of [`{"apiKey":"${key}`, '{"revision":"bad"}', Buffer.from([0xff]), Buffer.alloc(16 * 1024 + 1)]) {
    await writeFile(path, content);
    await assert.rejects(publicModelConnection(pi, 'vision'), hidesProviderDetails);
    await assert.rejects(saveModelConnection(pi, 'vision', vision), /配置/);
  }
  assert.equal(calls.length, 0);
});

test('config reads and saves reject symbolic links', async (t) => {
  const { dir, pi } = await fixture(t);
  const config = await savedVision(pi);
  const path = join(dir, configName);
  const target = join(dir, 'linked-config.json');
  await writeFile(target, JSON.stringify(config));
  await rm(path);
  try {
    await symlink(target, path, 'file');
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(error.code)) throw error;
    t.skip(`Cannot create a symlink in this scratch directory (${error.code})`);
    return;
  }
  await assert.rejects(selectedModelConnection(pi, 'vision', config.revision), /配置/);
  await assert.rejects(saveModelConnection(pi, 'vision', { ...vision, expectedRevision: config.revision }), /配置/);
  assert.equal((await lstat(path)).isSymbolicLink(), true);
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), config);
});

test('discovery requests the exact API base, filters model IDs, and never saves the draft', async (t) => {
  const { dir, pi, calls } = await fixture(t);
  const choices = Array.from({ length: 210 }, (_, index) => `vendor/model:${index}`);
  pi.net.fetch = async (request) => {
    calls.push(request);
    return reply({ data: [{ id: '' }, { id: ' bad' }, null, { id: 5 }, { id: 'x'.repeat(241) },
      { id: choices[0] }, ...choices.map(id => ({ id }))] });
  };
  assert.deepEqual(await listModelChoices(pi, 'vision', { ...vision, model: null }), choices.slice(0, 200));
  assert.deepEqual(calls[0], { url: `${endpoint}/models`, method: 'GET', headers: { Authorization: `Bearer ${key}` },
    redirect: 'error', responseType: 'base64', maxResponseBytes: capabilities.maxResponseBodyBytes, timeoutMs: 15000 });
  assert.deepEqual(await readdir(dir), []);
  pi.net.fetch = async () => reply({ data: {} });
  await assert.rejects(listModelChoices(pi, 'vision', vision), /模型列表/);
});

test('discovery applies saved key retention, clearing, and revision guards without writing', async (t) => {
  const { pi, calls } = await fixture(t);
  const saved = await savedVision(pi);
  const draft = { endpoint: `${endpoint}/`, apiKey: '', expectedRevision: saved.revision };
  pi.net.fetch = async (request) => { calls.push(request); return reply({ data: [] }); };
  await listModelChoices(pi, 'vision', draft);
  await listModelChoices(pi, 'vision', { ...draft, clearApiKey: true });
  await listModelChoices(pi, 'vision', { ...draft, endpoint: 'http://127.0.0.1:80/v1' });
  assert.deepEqual(calls.map(({ headers }) => headers.Authorization), [`Bearer ${key}`, undefined, undefined]);
  assert.equal(calls[2].url, 'http://127.0.0.1:80/v1/models');
  await assert.rejects(listModelChoices(pi, 'vision', { ...draft, expectedRevision: '' }), changed);
  assert.equal(calls.length, 3);
  assert.deepEqual(await selectedModelConnection(pi, 'vision', saved.revision), saved);
  pi.net.fetch = async () => {
    await saveModelConnection(pi, 'vision', { ...vision, expectedRevision: saved.revision });
    return reply({ data: [{ id: 'stale' }] });
  };
  await assert.rejects(listModelChoices(pi, 'vision', draft), changed);
});

test('transport pins the selected model connection and limits routes by kind', async (t) => {
  const { pi, calls } = await fixture(t);
  const saved = await savedVision(pi);
  for (const route of ['/embeddings', '//other.example.test/models', '/models?anything=1']) {
    await assert.rejects(requestModelJson(pi, 'vision', saved, route), /路径/);
  }
  await assert.rejects(requestModelJson(pi, 'vision', { ...saved, endpoint: 'https://other.example.test/v1' }, '/chat/completions'), changed);
  assert.equal(calls.length, 0);
  const payload = { model: saved.model, messages: [] };
  let checks = 0;
  pi.net.fetch = async (request) => { calls.push(request); return reply({ text: '图像' }); };
  assert.deepEqual(await requestModelJson(pi, 'vision', saved, '/chat/completions', {
    payload, maxResponseBytes: 1024, timeoutMs: 20000, check: async () => { checks++; },
  }), { text: '图像' });
  assert.equal(checks, 3);
  assert.deepEqual(calls[0], { url: `${endpoint}/chat/completions`, method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    redirect: 'error', responseType: 'base64', maxResponseBytes: 1024, timeoutMs: 20000 });
  const { revision } = await saveModelConnection(pi, 'embedding', { endpoint: 'http://127.0.0.1:4321/api', model: 'embed', expectedRevision: '' });
  const embedding = await selectedModelConnection(pi, 'embedding', revision);
  await requestModelJson(pi, 'embedding', embedding, '/embeddings', { payload: { model: 'embed', input: ['hello'] } });
  assert.equal(calls[1].url, 'http://127.0.0.1:4321/api/embeddings');
  assert.equal(calls[1].headers.Authorization, undefined);
});

test('cancellation and saved changes during network calls suppress delivery or results', async (t) => {
  const { pi, calls } = await fixture(t);
  const saved = await savedVision(pi);
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(requestModelJson(pi, 'vision', saved, '/chat/completions', { signal: cancelled.signal }), { name: 'AbortError' });
  pi.net.getCapabilities = async () => {
    await saveModelConnection(pi, 'vision', { ...vision, model: 'new-model', expectedRevision: saved.revision });
    return capabilities;
  };
  await assert.rejects(requestModelJson(pi, 'vision', saved, '/chat/completions'), changed);
  assert.equal(calls.length, 0);
  pi.net.getCapabilities = async () => capabilities;
  const { revision } = await publicModelConnection(pi, 'vision');
  const current = await selectedModelConnection(pi, 'vision', revision);
  pi.net.fetch = async () => {
    await saveModelConnection(pi, 'vision', { ...vision, expectedRevision: revision });
    return reply({ text: 'stale response' });
  };
  await assert.rejects(requestModelJson(pi, 'vision', current, '/chat/completions'), changed);
  const next = await selectedModelConnection(pi, 'vision', (await publicModelConnection(pi, 'vision')).revision);
  const pending = new AbortController();
  pi.net.fetch = async () => { pending.abort(); return reply({ text: 'late response' }); };
  await assert.rejects(requestModelJson(pi, 'vision', next, '/chat/completions', { signal: pending.signal }), { name: 'AbortError' });
});

test('transport requires bounded binary and redirect capabilities, then rejects unsafe responses', async (t) => {
  const { pi, calls } = await fixture(t);
  const saved = await savedVision(pi);
  const request = () => requestModelJson(pi, 'vision', saved, '/chat/completions', { maxResponseBytes: 8 });
  pi.net.getCapabilities = async () => ({ ...capabilities, fetchRedirectModes: ['follow'] });
  await assert.rejects(request(), /网络能力/);
  pi.net.getCapabilities = async () => ({ ...capabilities, binaryResponseBody: false });
  await assert.rejects(request(), /网络能力/);
  assert.equal(calls.length, 0);
  pi.net.getCapabilities = async () => capabilities;
  pi.net.fetch = async () => ({ status: 307, headers: { location: 'https://other.example.test/' } });
  await assert.rejects(request(), { code: 'REDIRECT_DISALLOWED' });
  for (const bodyBase64 of ['!!!!', 'AB==', Buffer.alloc(9, 32).toString('base64'),
    Buffer.from([0x22, 0xff, 0x22]).toString('base64'), Buffer.from('{broken').toString('base64')]) {
    pi.net.fetch = async () => ({ status: 200, bodyBase64 });
    await assert.rejects(request(), /响应/);
  }
  pi.net.fetch = async () => { throw new Error(`fixture provider detail ${key}`); };
  await assert.rejects(request(), hidesProviderDetails);
  pi.net.fetch = async () => reply({ error: `fixture provider detail ${key}` }, 401);
  await assert.rejects(request(), hidesProviderDetails);
});

test('JSON results never return the submitted key in nested values, object keys, or discovery IDs', async (t) => {
  const { pi } = await fixture(t);
  const saved = await savedVision(pi);
  for (const data of [{ nested: [{ message: `Bearer ${key}` }] }, { [`echo:${key}`]: true }]) {
    pi.net.fetch = async () => reply(data);
    await assert.rejects(requestModelJson(pi, 'vision', saved, '/chat/completions'), hidesProviderDetails);
  }
  pi.net.fetch = async () => reply({ data: [{ id: key }] });
  await assert.rejects(listModelChoices(pi, 'vision', { endpoint, expectedRevision: saved.revision }), hidesProviderDetails);
});
