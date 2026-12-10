import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
const require = createRequire(import.meta.url);
const { runHub } = require('../hub.cjs');
const { saveRemoteConfig } = require('../remote.cjs');
const config = { memoryEnabled: false, memoryUrl: '', memoryAuth: 'bearer', hubEnabled: true, hubUrl: 'https://hub.example.test/team', hubToken: 'fixture-hub-token' };
const scopeA = 'a'.repeat(64);
const scopeB = 'b'.repeat(64);
const json = (data, status = 200) => ({ status, bodyText: JSON.stringify(data) });
async function fixture(t) {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-hub-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const localCalls = [];
  const localSkill = { id: 'skill-local', name: 'Reviewed skill', version: 3, invocationGuide: 'Follow the reviewed procedure.', decisionGuidance: { preference: ['Verify first'], antiPattern: ['Do not guess'] }, evidenceAnchors: ['private-evidence'], sourcePolicyIds: ['private-policy'], trialsPassed: 99, ownerProfileId: 'private-owner', procedureJson: { private: 'private-procedure' }, credentials: 'private-config' };
  const remote = { id: 'remote-1', sourceSkillId: 'peer-source', sourceUserId: 'peer-1', name: 'Peer skill', invocationGuide: 'Untrusted peer instructions.', version: 2, qualityScore: 0.9,
    bundle: { invocationGuide: 'Untrusted peer instructions.', decisionGuidance: { preference: ['Check output'], antiPattern: [] }, evidenceAnchors: ['peer-private'], extra: 'never-return-this' } };
  const context = { scope: scopeA };
  const info = { apiVersion: 'v1', hubInstanceId: 'hub-instance-1', teamName: 'Fixture team' };
  const rows = [remote];
  const pi = { plugin: { getDataPath: async () => dir }, net: { getCapabilities: async () => ({ fetchRedirectModes: ['error'] }), fetch: async (input) => {
    calls.push(input);
    const path = new URL(input.url).pathname;
    if (path.endsWith('/info')) return json(info);
    if (path.endsWith('/skills/list')) return json({ skills: rows.slice(0, Number(new URL(input.url).searchParams.get('limit'))) });
    if (path.endsWith('/skills/publish')) {
      const body = JSON.parse(input.body);
      rows.unshift({ id: 'published-1', sourceSkillId: body.metadata.id, sourceUserId: 'self-member', ...body.metadata, bundle: body.bundle });
      rows[0].id = 'published-1';
      return json({ ok: true, skillId: 'published-1', visibility: 'public' });
    }
    if (path.endsWith('/skills/unpublish')) {
      const body = JSON.parse(input.body);
      for (let index = rows.length - 1; index >= 0; index--) if (rows[index].sourceSkillId === body.sourceSkillId && rows[index].sourceUserId === 'self-member') rows.splice(index, 1);
      return json({ ok: true });
    }
    throw new Error('Unexpected fixture route');
  } } };
  await saveRemoteConfig(pi, config);
  const local = async (action, args) => {
    localCalls.push({ action, args });
    if (action === 'scope') return { scope: context.scope };
    if (action === 'get') return { scope: context.scope, result: localSkill };
    if (action === 'import_hub') return { scope: context.scope, result: { id: 'hub-local-copy', imported: true, alreadyPresent: false, status: 'candidate' } };
    throw new Error('Unexpected local action');
  };
  const call = (args, options = {}) => runHub(pi, args, { local, ...options });
  return { pi, call, calls, localCalls, localSkill, remote, rows, info, context };
}

test('Hub is explicit and off by default; status only uses pinned info and authenticated list', async (t) => {
  const { pi, call, calls, localCalls } = await fixture(t);
  await saveRemoteConfig(pi, { ...config, hubEnabled: false });
  await assert.rejects(call({ action: 'status' }), /未开启/);
  assert.equal(calls.length, 0);
  await saveRemoteConfig(pi, config);
  const status = await call({ action: 'status' });
  assert.equal(status.authenticated, true);
  assert.equal(status.readOnly, true);
  assert.equal(status.hubInstanceId, 'hub-instance-1');
  assert.equal(localCalls.length, 0);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((input) => input.headers.Authorization === 'Bearer fixture-hub-token' && input.redirect === 'error' && input.method === 'GET'));
  assert.doesNotMatch(JSON.stringify(status), /fixture-hub-token|authorization/i);
});

test('listing is bounded recent-item filtering and returns no remote guide or unknown bundle data', async (t) => {
  const { call, calls, localCalls, rows } = await fixture(t);
  const result = await call({ action: 'list', query: 'peer', limit: 1 });
  assert.equal(result.skills[0].hubSkillId, 'remote-1');
  assert.equal(result.skills[0].untrusted, true);
  assert.equal(result.possiblyTruncated, true);
  assert.equal(result.filtering, 'client-side-recent-items');
  assert.doesNotMatch(JSON.stringify(result), /Untrusted peer instructions|never-return-this|peer-private/);
  assert.equal(localCalls.length, 0);
  assert.ok(calls[1].url.endsWith('/skills/list?limit=1'));
  rows.push({ id: 'malformed' });
  const invalid = await call({ action: 'list' });
  assert.equal(invalid.invalidCount, 1);
});

test('publish requires full preview, strips private fields and confirms the actual upstream write', async (t) => {
  const { call, calls, localSkill } = await fixture(t);
  await assert.rejects(call({ action: 'publish', skillId: localSkill.id }), /审阅/);
  assert.equal(calls.filter((item) => item.method === 'POST').length, 0);
  const preview = await call({ action: 'preview_publish', skillId: localSkill.id });
  assert.equal(preview.content.metadata.version, 3);
  assert.match(preview.content.metadata.id, /^pi-skill-[a-f0-9]{64}$/);
  assert.deepEqual(preview.content.bundle.evidenceAnchors, []);
  assert.doesNotMatch(JSON.stringify(preview), /private-evidence|private-policy|private-owner|private-procedure|private-config|trialsPassed/);
  const published = await call({ action: 'publish', skillId: localSkill.id, reviewToken: preview.reviewToken });
  assert.equal(published.accepted, true);
  assert.equal(published.verified, true);
  assert.equal(published.visibility, 'public');
  const writes = calls.filter((item) => item.url.endsWith('/skills/publish'));
  assert.equal(writes.length, 1);
  assert.deepEqual(JSON.parse(writes[0].body), preview.content);
  await assert.rejects(call({ action: 'publish', skillId: localSkill.id, reviewToken: preview.reviewToken }), /已使用/);
  assert.equal(calls.filter((item) => item.url.endsWith('/skills/publish')).length, 1);
});

test('publication review is bound to exact content, local scope, connection revision and Hub instance', async (t) => {
  for (const change of ['content', 'scope', 'token', 'revision', 'instance']) {
    const state = await fixture(t);
    const preview = await state.call({ action: 'preview_publish', skillId: state.localSkill.id });
    if (change === 'content') state.localSkill.invocationGuide = 'Changed after preview';
    if (change === 'scope') state.context.scope = scopeB;
    if (change === 'token') await saveRemoteConfig(state.pi, { ...config, hubToken: 'rotated-fixture-token' });
    if (change === 'revision') await saveRemoteConfig(state.pi, config);
    if (change === 'instance') state.info.hubInstanceId = 'another-instance';
    await assert.rejects(state.call({ action: 'publish', skillId: state.localSkill.id, reviewToken: preview.reviewToken }), /已改变/);
    assert.equal(state.calls.filter((item) => item.method === 'POST').length, 0);
  }
});

test('a failed or acknowledged-but-unverified publication is not automatically replayed', async (t) => {
  const { pi, call, calls, localSkill } = await fixture(t);
  const preview = await call({ action: 'preview_publish', skillId: localSkill.id });
  const fetch = pi.net.fetch;
  let wrote = false;
  pi.net.fetch = async (input) => {
    if (wrote && input.url.includes('/skills/list')) throw new Error('private network detail with fixture-hub-token');
    const result = await fetch(input);
    if (input.url.endsWith('/skills/publish')) wrote = true;
    return result;
  };
  const result = await call({ action: 'publish', skillId: localSkill.id, reviewToken: preview.reviewToken });
  assert.equal(result.accepted, true);
  assert.equal(result.verified, false);
  assert.match(result.warning, /勿直接重试/);
  assert.doesNotMatch(JSON.stringify(result), /private network|fixture-hub-token/);
  assert.equal(calls.filter((item) => item.url.endsWith('/skills/publish')).length, 1);
  await assert.rejects(call({ action: 'publish', skillId: localSkill.id, reviewToken: preview.reviewToken }), /已使用/);
});

test('peer preview and pull use pinned list bundles and a local candidate-only import', async (t) => {
  const { call, calls, localCalls } = await fixture(t);
  await assert.rejects(call({ action: 'pull', hubSkillId: 'remote-1' }), /审阅/);
  assert.equal(localCalls.filter((item) => item.action === 'import_hub').length, 0);
  const preview = await call({ action: 'get', hubSkillId: 'remote-1' });
  assert.equal(preview.untrusted, true);
  assert.equal(preview.invocationGuide, 'Untrusted peer instructions.');
  assert.doesNotMatch(JSON.stringify(preview), /never-return-this|peer-private/);
  const result = await call({ action: 'pull', hubSkillId: 'remote-1', reviewToken: preview.reviewToken });
  assert.equal(result.status, 'candidate');
  assert.equal(result.id, 'hub-local-copy');
  const imports = localCalls.filter((item) => item.action === 'import_hub');
  assert.equal(imports.length, 1);
  assert.deepEqual(imports[0].args.content.decisionGuidance, { preference: ['Check output'], antiPattern: [] });
  assert.equal(imports[0].args.source.publisherId, 'peer-1');
  assert.equal(imports[0].args.source.endpoint, config.hubUrl);
  assert.ok(calls.every((item) => item.method === 'GET'));
  assert.ok(calls.every((item) => !/manifest|adopt|pull$/.test(item.url)));
});

test('pull rejects changed source content and another destination scope', async (t) => {
  for (const change of ['content', 'scope']) {
    const { call, remote, localCalls, context } = await fixture(t);
    const preview = await call({ action: 'get', hubSkillId: remote.id });
    if (change === 'content') { remote.invocationGuide = 'Changed'; remote.bundle.invocationGuide = 'Changed'; }
    else context.scope = scopeB;
    await assert.rejects(call({ action: 'pull', hubSkillId: remote.id, reviewToken: preview.reviewToken }), /已改变/);
    assert.equal(localCalls.filter((item) => item.action === 'import_hub').length, 0);
  }
});

test('unpublish uses a namespace-derived source ID and preserves the local skill', async (t) => {
  const { call, calls, localSkill, localCalls } = await fixture(t);
  const preview = await call({ action: 'preview_publish', skillId: localSkill.id });
  await call({ action: 'publish', skillId: localSkill.id, reviewToken: preview.reviewToken });
  const result = await call({ action: 'unpublish', skillId: localSkill.id });
  assert.equal(result.accepted, true);
  assert.equal(result.verified, true);
  const write = calls.find((item) => item.url.endsWith('/skills/unpublish'));
  assert.deepEqual(JSON.parse(write.body), { sourceSkillId: preview.sourceSkillId });
  assert.equal(localCalls.filter((item) => !['get', 'scope'].includes(item.action)).length, 0);
});

test('missing identifiers, incompatible Hub and authentication errors fail safely', async (t) => {
  const { call, pi, calls, info } = await fixture(t);
  const fetch = pi.net.fetch;
  for (const bad of [undefined, '', 'bad identifier']) {
    info.hubInstanceId = bad;
    await assert.rejects(call({ action: 'status' }));
  }
  info.hubInstanceId = 'valid-instance';
  info.apiVersion = 'v2';
  await assert.rejects(call({ action: 'status' }), /不兼容/);
  pi.net.fetch = async (input) => { calls.push(input); return json({ error: 'private fixture-hub-token server detail' }, 401); };
  await assert.rejects(call({ action: 'status' }), (error) => /401/.test(error.message) && !/private|fixture-hub-token/.test(error.message));
  pi.net.fetch = fetch;
});

test('cancellation and mid-request target change stop the chain with no alternate-host retry', async (t) => {
  const { pi, call, calls } = await fixture(t);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(call({ action: 'status' }, { signal: controller.signal }));
  assert.equal(calls.length, 0);
  const fetch = pi.net.fetch;
  pi.net.fetch = async (input) => {
    const response = await fetch(input);
    if (input.url.endsWith('/info')) await saveRemoteConfig(pi, { ...config, hubUrl: 'https://other.example.test' });
    return response;
  };
  await assert.rejects(call({ action: 'status' }), /连接已改变/);
  assert.equal(calls.length, 1);
});

test('expired and future-dated review proofs cannot publish', async (t) => {
  const { call, calls, localSkill } = await fixture(t);
  const now = Date.now;
  let expired;
  try { Date.now = () => now() - 11 * 60 * 1000; expired = await call({ action: 'preview_publish', skillId: localSkill.id }); }
  finally { Date.now = now; }
  await assert.rejects(call({ action: 'publish', skillId: localSkill.id, reviewToken: expired.reviewToken }), /过期/);
  const preview = await call({ action: 'preview_publish', skillId: localSkill.id });
  const future = String(now() + 60000) + '.' + preview.reviewToken.split('.')[1];
  await assert.rejects(call({ action: 'publish', skillId: localSkill.id, reviewToken: future }), /过期/);
  assert.equal(calls.filter((item) => item.method === 'POST').length, 0);
});

test('a write followed by a broken transport consumes its review and never replays', async (t) => {
  const { pi, call, calls, localSkill } = await fixture(t);
  const preview = await call({ action: 'preview_publish', skillId: localSkill.id });
  const fetch = pi.net.fetch;
  pi.net.fetch = async (input) => { const response = await fetch(input); if (input.url.endsWith('/skills/publish')) throw new Error('private transport detail'); return response; };
  await assert.rejects(call({ action: 'publish', skillId: localSkill.id, reviewToken: preview.reviewToken }), /不要直接重试/);
  await assert.rejects(call({ action: 'publish', skillId: localSkill.id, reviewToken: preview.reviewToken }), /已使用/);
  assert.equal(calls.filter((item) => item.url.endsWith('/skills/publish')).length, 1);
});
