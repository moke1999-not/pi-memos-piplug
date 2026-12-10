import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { remoteConfig, saveRemoteConfig, memoryConnection, hubConnection, fetchConnection, normalizeRemoteUrl } = require('../remote.cjs');
const options = { memoryEnabled: true, memoryUrl: 'https://memory.example.test/memos/', memoryToken: 'fixture-memory-token', memoryAuth: 'bearer', hubEnabled: false, hubUrl: '' };
async function fixture(t) {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-remote-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const pi = { plugin: { getDataPath: async () => dir }, net: {
    getCapabilities: async () => ({ fetchRedirectModes: ['error'] }),
    fetch: async (input) => { calls.push(input); return { status: 200, bodyText: '{}' }; },
  } };
  return { dir, pi, calls };
}

test('remote mode is off by default and local requests have no remote credentials', async (t) => {
  const { pi, calls } = await fixture(t);
  const config = await remoteConfig(pi);
  assert.equal(config.memoryEnabled, false);
  assert.equal(config.hubEnabled, false);
  const connection = await memoryConnection(pi, 8123);
  await fetchConnection(pi, connection, '/product/get_memory', { payload: { page: 1 } });
  assert.equal(calls[0].url, 'http://127.0.0.1:8123/product/get_memory');
  assert.equal(calls[0].headers.Authorization, undefined);
  assert.equal(calls[0].redirect, 'error');
});

test('remote endpoints are HTTPS bases without credentials, fragments, queries or escaped paths', () => {
  assert.equal(normalizeRemoteUrl('https://memory.example.test/memos/'), 'https://memory.example.test/memos');
  for (const value of ['http://example.test', 'file:///x', 'https://user:pass@example.test', 'https://example.test/?token=x',
    'https://example.test/#x', 'https://example.test/a/../b', 'https://example.test/%2e%2e/x',
    'https://example.test/a%2fb', 'https://example.test\\other', 'https://example.test:0', 'https://169.254.169.254', 'https://metadata.google.internal']) {
    assert.throws(() => normalizeRemoteUrl(value), undefined, value);
  }
});

test('remote config stores service tokens separately and never returns them', async (t) => {
  const { pi, dir, calls } = await fixture(t);
  const saved = await saveRemoteConfig(pi, options);
  assert.equal(saved.memoryTokenConfigured, true);
  assert.doesNotMatch(JSON.stringify(saved), /fixture-memory-token|memoryToken"/);
  const status = await remoteConfig(pi);
  assert.equal(status.memoryUrl, 'https://memory.example.test/memos');
  assert.equal(calls.length, 0);
  const connection = await memoryConnection(pi, 8000);
  await fetchConnection(pi, connection, '/openapi.json');
  assert.equal(calls[0].url, 'https://memory.example.test/memos/openapi.json');
  assert.equal(calls[0].headers.Authorization, 'Bearer fixture-memory-token');
  const stored = JSON.parse(await readFile(join(dir, 'remote.json'), 'utf8'));
  assert.equal(stored.memoryToken, 'fixture-memory-token');
});

test('blank token preserves the same target only, and raw API keys are supported', async (t) => {
  const { pi, calls } = await fixture(t);
  await saveRemoteConfig(pi, options);
  await saveRemoteConfig(pi, { ...options, memoryToken: '', memoryAuth: 'raw' });
  await fetchConnection(pi, await memoryConnection(pi, 8000), '/product/search', { payload: { query: 'safe' } });
  assert.equal(calls[0].headers.Authorization, 'fixture-memory-token');
  await assert.rejects(saveRemoteConfig(pi, { ...options, memoryUrl: 'https://other.example.test', memoryToken: '' }), /令牌/);
  assert.equal((await remoteConfig(pi)).memoryUrl, 'https://memory.example.test/memos');
});

test('configuration rejects invalid flags, header injection and unknown auth modes without writes', async (t) => {
  const { pi } = await fixture(t);
  for (const patch of [{ memoryEnabled: 'true' }, { hubEnabled: 1 }, { memoryAuth: 'basic' },
    { memoryToken: 'bad\r\nX-Injected: yes' }, { memoryToken: 'x'.repeat(4097) }, { hubUrl: 'https://user:pass@hub.test' }]) {
    await assert.rejects(saveRemoteConfig(pi, { ...options, ...patch }));
    assert.equal((await remoteConfig(pi)).memoryEnabled, false);
  }
});

test('hub tokens are independent and cannot leak to REST or the local control plane', async (t) => {
  const { pi, calls } = await fixture(t);
  await saveRemoteConfig(pi, { ...options, hubEnabled: true, hubUrl: 'https://hub.example.test', hubToken: 'fixture-hub-token' });
  await fetchConnection(pi, await hubConnection(pi), '/api/v1/hub/skills');
  await fetchConnection(pi, await memoryConnection(pi, 8000), '/product/search', { payload: {} });
  assert.equal(calls[0].headers.Authorization, 'Bearer fixture-hub-token');
  assert.equal(calls[1].headers.Authorization, 'Bearer fixture-memory-token');
  await saveRemoteConfig(pi, { ...options, memoryEnabled: false });
  await fetchConnection(pi, await memoryConnection(pi, 8000), '/product/search', { payload: {} });
  assert.equal(calls[2].headers.Authorization, undefined);
  await assert.rejects(hubConnection(pi), /未开启/);
});

test('clearing a token requires disabling its connection, and disabled modes issue no traffic', async (t) => {
  const { pi, calls } = await fixture(t);
  await saveRemoteConfig(pi, options);
  await assert.rejects(saveRemoteConfig(pi, { ...options, memoryToken: '', clearMemoryToken: true }), /令牌/);
  await saveRemoteConfig(pi, { ...options, memoryEnabled: false, memoryToken: '', clearMemoryToken: true });
  assert.equal((await remoteConfig(pi)).memoryTokenConfigured, false);
  assert.equal(calls.length, 0);
});

test('a captured remote target fails closed after endpoint, token or enabled state changes', async (t) => {
  const { pi, calls } = await fixture(t);
  for (const patch of [{ memoryUrl: 'https://other.example.test' }, { memoryToken: 'replacement-token' }, { memoryEnabled: false }]) {
    await saveRemoteConfig(pi, options);
    const connection = await memoryConnection(pi, 8000);
    await saveRemoteConfig(pi, { ...options, ...patch });
    await assert.rejects(fetchConnection(pi, connection, '/product/add', { payload: { private: 'content' } }), /连接已改变/);
  }
  assert.equal(calls.length, 0);
});

test('cancellation and changed configuration after a capability await prevent delivery', async (t) => {
  const { pi, calls } = await fixture(t);
  await saveRemoteConfig(pi, options);
  const connection = await memoryConnection(pi, 8000);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(fetchConnection(pi, connection, '/product/add', { signal: controller.signal, payload: {} }));
  pi.net.getCapabilities = async () => {
    await saveRemoteConfig(pi, { ...options, memoryEnabled: false });
    return { fetchRedirectModes: ['error'] };
  };
  await assert.rejects(fetchConnection(pi, connection, '/product/add', { payload: {} }), /连接已改变/);
  assert.equal(calls.length, 0);
});

test('transport refuses redirects, path escapes and oversized replies without retries', async (t) => {
  const { pi, calls } = await fixture(t);
  await saveRemoteConfig(pi, options);
  const connection = await memoryConnection(pi, 8000);
  for (const path of ['//other.test/path', '/../x', '/a\\b', '/a#x']) {
    await assert.rejects(fetchConnection(pi, connection, path));
  }
  pi.net.fetch = async () => { calls.push('once'); return { status: 307, bodyText: 'do not follow' }; };
  await assert.rejects(fetchConnection(pi, connection, '/product/add', { payload: {} }), (error) => error.code === 'REDIRECT_DISALLOWED');
  assert.equal(calls.length, 1);
  pi.net.fetch = async () => ({ status: 200, bodyText: 'x'.repeat(1025) });
  await assert.rejects(fetchConnection(pi, connection, '/openapi.json', { maxResponseBytes: 1024 }), /响应/);
});

test('malformed persisted configuration fails closed instead of silently reverting to local', async (t) => {
  const { pi, dir } = await fixture(t);
  await writeFile(join(dir, 'remote.json'), '{broken');
  await assert.rejects(memoryConnection(pi, 8000), /远程配置/);
  await writeFile(join(dir, 'remote.json'), JSON.stringify({ ...options, version: 999 }));
  await assert.rejects(memoryConnection(pi, 8000), /远程配置/);
});

test('bounded binary transport follows the real host contract and decodes UTF-8', async (t) => {
  const { pi } = await fixture(t);
  const target = await memoryConnection(pi, 8000);
  pi.net.getCapabilities = async () => ({ fetchRedirectModes: ['error'], binaryResponseBody: true, maxResponseBodyBytes: 1024 });
  let input;
  const text = JSON.stringify({ message: '远程记忆' });
  pi.net.fetch = async (request) => { input = request; return { status: 200, bodyText: '', bodyBase64: Buffer.from(text).toString('base64') }; };
  const result = await fetchConnection(pi, target, '/openapi.json');
  assert.equal(input.responseType, 'base64'); assert.equal(input.maxResponseBytes, 1024);
  assert.equal(input.redirect, 'error'); assert.equal(result.bodyText, text);
  pi.net.getCapabilities = async () => ({ fetchRedirectModes: ['error'] });
  pi.net.fetch = async (request) => { input = request; return { status: 200, bodyText: text }; };
  await fetchConnection(pi, target, '/openapi.json');
  assert.equal(Object.hasOwn(input, 'maxResponseBytes'), false);
});

test('binary responses reject noncanonical, oversized and malformed UTF-8 data', async (t) => {
  const { pi } = await fixture(t); const target = await memoryConnection(pi, 8000);
  pi.net.getCapabilities = async () => ({ fetchRedirectModes: ['error'], binaryResponseBody: true });
  for (const encoded of ['!!!!', 'A===', Buffer.from('12345').toString('base64'), Buffer.from([255]).toString('base64')]) {
    pi.net.fetch = async () => ({ status: 200, bodyText: '', bodyBase64: encoded });
    await assert.rejects(fetchConnection(pi, target, '/openapi.json', { maxResponseBytes: 4 }), /响应/);
  }
});
