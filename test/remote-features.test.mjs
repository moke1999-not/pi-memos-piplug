import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import remote from '../remote.cjs';
import features from '../remote-features.cjs';

const { executeRemote, executeHub } = features;
const settingsKey = 'remoteFeaturesEnabled';
const memoryEndpoint = 'https://memory.example.test/rest';
const hubEndpoint = 'https://hub.example.test/team';
const memoryToken = 'example-rest-unit-token';
const hubToken = 'example-hub-unit-token';
const scope = { userId: 'user-fixture', cubeId: 'cube-fixture' };
const config = { memoryEnabled: true, memoryUrl: memoryEndpoint, memoryAuth: 'raw', memoryToken,
  hubEnabled: true, hubUrl: hubEndpoint, hubToken };
const json = (body, status = 200) => ({ status, bodyText: JSON.stringify(body) });
const result = (data) => json({ code: 200, data });
const item = { id: 'stored-id', memory: 'Stored text from the configured Cube.', metadata: { user_name: scope.cubeId, user_id: scope.userId, extra: 'unexposed' } };
const bucket = (memories, total_nodes = memories.length, cube_id = scope.cubeId) => ({ cube_id, memories, total_nodes });
const pages = (...buckets) => result({ text_mem: buckets, pref_mem: [], tool_mem: [], skill_mem: [] });

async function fixture(t) {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), 'memos-remote-features-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const settings = {};
  const pi = { plugin: { getDataPath: async () => dir, getSettings: async () => settings }, net: {
    getCapabilities: async () => ({ fetchRedirectModes: ['error'] }),
  } };
  const state = { reply: () => { throw new Error('Unexpected fixture request'); } };
  pi.net.fetch = async (request) => {
    calls.push(request);
    return state.reply(request, request.body === undefined ? undefined : JSON.parse(request.body));
  };
  const saved = await remote.saveRemoteConfig(pi, config);
  return { pi, state, calls, settings, saved, call: (args, options) => executeRemote(pi, args, { ...scope, ...options }) };
}

test('legacy enabled flags require a fresh explicit opt-in for both user entry points', async (t) => {
  const { pi, call, settings, calls } = await fixture(t);
  for (const value of [undefined, false, 'true']) {
    settings[settingsKey] = value;
    await assert.rejects(call({ action: 'status' }), /未开启/);
    await assert.rejects(executeHub(pi, { action: 'list' }), /未开启/);
  }
  settings[settingsKey] = true;
  await remote.saveRemoteConfig(pi, { ...config, memoryEnabled: false, hubEnabled: false });
  await assert.rejects(call({ action: 'list' }), /未开启/);
  await assert.rejects(executeHub(pi, { action: 'list' }), /未开启/);
  assert.equal(calls.length, 0);
});

test('REST uses exact routes, retains scoped IDs, and returns a bounded stored page', async (t) => {
  const { call, calls, state, settings, saved } = await fixture(t);
  settings[settingsKey] = true;
  state.reply = ({ url }, body) => {
    if (url.endsWith('/openapi.json')) return json({ openapi: '3.1.0', paths: Object.fromEntries(
      ['get_memory', 'add', 'search', 'feedback'].map((name) => ['/product/' + name, { post: {} }])) });
    assert.equal(body.user_id, scope.userId);
    if (url.endsWith('/get_memory')) {
      assert.equal(body.mem_cube_id, scope.cubeId);
      assert.equal(body.include_tool_memory, false);
      assert.equal(body.include_skill_memory, false);
      if (body.include_preference) return result({ text_mem: [bucket([])], pref_mem: [bucket([{ ...item, id: 'pref-id' }])] });
      assert.equal(body.page_size, 1);
      return pages(bucket([item], 3));
    }
    assert.equal(url, memoryEndpoint + '/product/search');
    assert.deepEqual(body.readable_cube_ids, [scope.cubeId]);
    assert.equal(body.query, 'query fixture');
    assert.equal(body.top_k, 2);
    return result({ text_mem: [bucket([item])], pref_mem: [] });
  };
  const status = await call({ action: 'status' }, { expectedRemoteRevision: saved.revision });
  assert.equal(status.status, 'ready');
  assert.equal(status.authenticated, true);
  assert.doesNotMatch(JSON.stringify(status), /user-fixture|Stored text|example-rest-unit-token/);
  const pulled = await call({ action: 'pull', page: 2, limit: 1, userId: 'ignored', cubeId: 'ignored' });
  assert.equal(pulled.page, 2);
  assert.equal(pulled.nextPage, 3);
  assert.equal(pulled.total, 3);
  assert.deepEqual(pulled.memories, [{ memoryId: item.id, text: item.memory, kind: 'text' }]);
  const listed = await call({ action: 'list', kind: 'preference' });
  assert.equal(listed.nextPage, null);
  assert.deepEqual(listed.memories, [{ memoryId: 'pref-id', text: item.memory, kind: 'preference' }]);
  assert.deepEqual((await call({ action: 'search', text: 'query fixture', limit: 2 })).memories, pulled.memories);
  assert.equal(calls.length, 5);
  assert.ok(calls.every((request) => request.url.startsWith(memoryEndpoint + '/') &&
    request.headers.Authorization === memoryToken && request.redirect === 'error'));
});

test('remember pushes explicit text; feedback proves record scope before submitting it', async (t) => {
  const { call, calls, state, settings } = await fixture(t);
  settings[settingsKey] = true;
  state.reply = ({ url }, body) => {
    if (url.endsWith('/get_memory')) {
      assert.deepEqual(body.filter, { and: [{ id: item.id }, { user_name: scope.cubeId }] });
      return result({ text_mem: [bucket([item])], pref_mem: [bucket([])] });
    }
    assert.equal(body.user_id, scope.userId);
    assert.deepEqual(body.writable_cube_ids, [scope.cubeId]);
    assert.equal(body.async_mode, 'sync');
    if (url.endsWith('/add')) {
      assert.deepEqual(body.messages, [{ role: 'user', content: item.memory }]);
      assert.deepEqual(body.chat_history, []);
      return result([{ cube_id: scope.cubeId, memory_id: 'new-id' }]);
    }
    assert.equal(url, memoryEndpoint + '/product/feedback');
    assert.deepEqual(body.retrieved_memory_ids, [item.id]);
    assert.deepEqual(body.history, [{ role: 'assistant', content: item.memory }]);
    assert.equal(body.feedback_content, 'Correction fixture');
    return result([{ cube_id: scope.cubeId, record: { add: [], update: [{}] } }]);
  };
  assert.equal((await call({ action: 'remember', text: item.memory })).stored, 1);
  assert.equal((await call({ action: 'feedback', memoryId: item.id, text: 'Correction fixture' })).updated, 1);
  state.reply = () => result({ text_mem: [bucket([{ ...item, id: 'different-id' }])], pref_mem: [bucket([])] });
  await assert.rejects(call({ action: 'feedback', memoryId: item.id, text: 'Correction fixture' }), /不符/);
  state.reply = () => result({ text_mem: [bucket([item], 2)], pref_mem: [bucket([])] });
  await assert.rejects(call({ action: 'feedback', memoryId: item.id, text: 'Correction fixture' }), /不符/);
  assert.equal(calls.filter(({ url }) => url.endsWith('/feedback')).length, 1);
});

test('invalid pagination, scope, row data, and tokens fail closed for a pull', async (t) => {
  const { call, state, settings, calls } = await fixture(t);
  settings[settingsKey] = true;
  await assert.rejects(call({ action: 'pull', limit: 51 }), /结果数量/);
  await assert.rejects(call({ action: 'list' }, { cubeId: undefined }), /ID/);
  assert.equal(calls.length, 0);
  for (const response of [pages(bucket([item], 3)), pages(bucket([item], 1, 'other-cube')),
    pages(bucket([{ ...item, metadata: { user_id: 'other-user' } }])), pages(bucket([item, item])),
    pages(bucket([{ ...item, memory: 'x'.repeat(4001) }])), pages(bucket([{ ...item, memory: 'Echo ' + memoryToken }])),
    pages(bucket([item]), bucket([]))]) {
    state.reply = () => response;
    await assert.rejects(call({ action: 'pull' }), (error) => !error.message.includes(memoryToken));
  }
});

test('redirects, malformed HTTP and backend errors never replay or expose private details', async (t) => {
  const { pi, call, calls, state, settings, saved } = await fixture(t);
  settings[settingsKey] = true;
  state.reply = () => json({ detail: memoryToken }, 307);
  await assert.rejects(call({ action: 'list' }), { code: 'REDIRECT_DISALLOWED' });
  state.reply = () => json({ detail: memoryToken }, 401);
  await assert.rejects(call({ action: 'remember', text: 'Fixture' }), (error) => /401/.test(error.message) && !error.message.includes(memoryToken));
  state.reply = () => json({ code: 200, data: [] }, memoryToken);
  await assert.rejects(call({ action: 'remember', text: 'Fixture' }), (error) => !error.message.includes(memoryToken));
  state.reply = () => { throw new Error(memoryToken); };
  await assert.rejects(call({ action: 'remember', text: 'Fixture' }), (error) => !error.message.includes(memoryToken));
  await remote.saveRemoteConfig(pi, config);
  await assert.rejects(call({ action: 'list' }, { expectedRemoteRevision: saved.revision }), { code: 'CONNECTION_CHANGED' });
  pi.net.getCapabilities = async () => {
    settings[settingsKey] = false;
    return { fetchRedirectModes: ['error'] };
  };
  await assert.rejects(call({ action: 'remember', text: 'Fixture' }), /未开启/);
  assert.equal(calls.length, 4);
});

test('pull discards replies if the connection changes and refuses aborted or unsafe transports', async (t) => {
  const { pi, call, state, settings, calls } = await fixture(t);
  settings[settingsKey] = true;
  pi.net.getCapabilities = async () => ({ fetchRedirectModes: ['follow'] });
  await assert.rejects(call({ action: 'pull' }), { code: 'REDIRECT_UNSUPPORTED' });
  pi.net.getCapabilities = async () => ({ fetchRedirectModes: ['error'] });
  await assert.rejects(call({ action: 'pull' }, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(calls.length, 0);
  state.reply = async () => {
    await remote.saveRemoteConfig(pi, config);
    return pages(bucket([item]));
  };
  await assert.rejects(call({ action: 'pull' }), { code: 'CONNECTION_CHANGED' });
  assert.equal(calls.length, 1);
});

test('Hub delegates reviewed imports and publications without exposing other actions', async (t) => {
  const { pi, calls, state, settings, saved } = await fixture(t);
  settings[settingsKey] = true;
  const rows = [{ id: 'peer-id', sourceSkillId: 'peer-source', sourceUserId: 'peer', name: 'Peer skill', version: 1,
    bundle: { invocationGuide: 'Verify the fixture', decisionGuidance: { preference: [], antiPattern: [] } } }];
  state.reply = ({ url }, body) => {
    if (url.endsWith('/info')) return json({ apiVersion: 'v1', hubInstanceId: 'instance', teamName: 'Fixture team' });
    if (url.includes('/skills/list')) return json({ skills: rows });
    assert.equal(url, hubEndpoint + '/api/v1/hub/skills/publish');
    rows.push({ ...body.metadata, id: 'published-id', sourceSkillId: body.metadata.id, sourceUserId: 'member', bundle: body.bundle });
    return json({ ok: true, skillId: 'published-id', visibility: 'public' });
  };
  const localCalls = [];
  const local = async (action, args) => {
    localCalls.push({ action, args });
    const scope = 'a'.repeat(64);
    if (action === 'scope') return { scope };
    if (action === 'get') return { scope, result: { ...rows[0].bundle, id: 'local-id', name: 'Local skill', version: 1 } };
    assert.equal(action, 'import_hub');
    return { scope, result: { id: 'new-local-id', status: 'candidate' } };
  };
  const hub = (args) => executeHub(pi, args, { local, expectedRemoteRevision: saved.revision });
  await assert.rejects(hub({ action: 'unsupported_action' }), /不支持/);
  assert.equal(calls.length, 0);
  assert.equal((await hub({ action: 'list' })).skills[0].hubSkillId, 'peer-id');
  assert.equal(localCalls.length, 0);
  const preview = await hub({ action: 'get', hubSkillId: 'peer-id' });
  const copied = await hub({ action: 'pull', hubSkillId: 'peer-id', reviewToken: preview.reviewToken });
  assert.equal(copied.status, 'candidate');
  const publish = await hub({ action: 'preview_publish', skillId: 'local-id' });
  const published = await hub({ action: 'publish', skillId: 'local-id', reviewToken: publish.reviewToken });
  assert.equal(published.verified, true);
  assert.ok(calls.every((request) => request.url.startsWith(hubEndpoint + '/api/v1/hub/') &&
    request.headers.Authorization === 'Bearer ' + hubToken && request.redirect === 'error'));
});
