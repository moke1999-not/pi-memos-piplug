import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { runHub } from '../hub.cjs';
import { saveRemoteConfig } from '../remote.cjs';

async function fixture(t) {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-hub-admin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const settings = { remoteFeaturesEnabled: true };
  let pending = [{ id: 'pending-user', username: 'new-member', status: 'pending', role: 'member' }];
  let users = [{ id: 'active-user', username: 'active-member', status: 'active', role: 'member', isOwner: false }];
  const calls = [];
  const pi = { plugin: { getDataPath: async () => dir, getSettings: async () => settings }, net: {
    getCapabilities: async () => ({ fetchRedirectModes: ['error'] }),
    fetch: async input => {
      const url = new URL(input.url); calls.push({ path: url.pathname, body: input.body && JSON.parse(input.body), auth: input.headers.Authorization });
      let data;
      if (url.pathname.endsWith('/info')) data = { apiVersion: 'v1', hubInstanceId: 'admin-test-hub', teamName: 'Fixture hub' };
      else if (url.pathname.endsWith('/admin/pending-users')) data = { users: pending };
      else if (url.pathname.endsWith('/admin/users')) data = { users };
      else if (url.pathname.endsWith('/approve-user')) { data = { status: 'active', token: 'member-token-one-time-secret-123456789' }; pending = []; users = [...users, { id: 'pending-user', username: 'new-member', status: 'active', role: 'member', isOwner: false }]; }
      else if (url.pathname.endsWith('/reject-user')) { data = { status: 'rejected' }; pending = []; }
      else if (url.pathname.endsWith('/remove-user')) { data = { status: 'removed' }; users = users.filter(user => user.id !== 'active-user'); }
      else throw new Error('Unexpected Hub route: ' + url.pathname);
      return { status: 200, bodyText: JSON.stringify(data) };
    },
  } };
  const saved = await saveRemoteConfig(pi, { version: 1, memoryEnabled: false, memoryUrl: '', memoryToken: '', memoryAuth: 'bearer', hubEnabled: true,
    hubUrl: 'https://hub.example.test', hubToken: 'hub-admin-token', revision: '' });
  const options = { adminContext: async () => 'fixture-session', expectedRemoteRevision: saved.revision };
  return { pi, calls, saved, options, set pending(value) { pending = value; }, set users(value) { users = value; } };
}

test('Hub admin snapshot uses the separate Hub credential and lists pending/active members read-only', async t => {
  const f = await fixture(t); const result = await runHub(f.pi, { action: 'admin_snapshot' }, f.options);
  assert.equal(result.role, 'hub_admin'); assert.equal(result.pending[0].id, 'pending-user'); assert.equal(result.users[0].id, 'active-user');
  assert.ok(f.calls.every(call => call.auth === 'Bearer hub-admin-token'));
  assert.deepEqual(f.calls.map(call => call.path).filter(path => path.includes('/admin/')).sort(), ['/api/v1/hub/admin/pending-users', '/api/v1/hub/admin/users'].sort());
});

test('approve is previewed, snapshot-bound, one-use and returns a member token only once', async t => {
  const f = await fixture(t); const preview = await runHub(f.pi, { action: 'admin_review', operation: 'approve', userId: 'pending-user' }, f.options);
  assert.equal(preview.user.name, 'new-member');
  await assert.rejects(runHub(f.pi, { action: 'admin_approve', userId: 'pending-user', reviewToken: preview.reviewToken }, f.options), /再次确认/);
  const approved = await runHub(f.pi, { action: 'admin_approve', userId: 'pending-user', reviewToken: preview.reviewToken, confirmed: true }, f.options);
  assert.equal(approved.accepted, true); assert.equal(approved.memberToken, 'member-token-one-time-secret-123456789'); assert.equal(approved.tokenShownOnce, true);
  await assert.rejects(runHub(f.pi, { action: 'admin_approve', userId: 'pending-user', reviewToken: preview.reviewToken, confirmed: true }, f.options), /已不存在|重新审阅|已使用/);
});

test('stale membership previews and attempts to remove owner/admin are refused before a write', async t => {
  const f = await fixture(t); const preview = await runHub(f.pi, { action: 'admin_review', operation: 'reject', userId: 'pending-user' }, f.options);
  f.pending = [];
  await assert.rejects(runHub(f.pi, { action: 'admin_reject', userId: 'pending-user', reviewToken: preview.reviewToken, confirmed: true }, f.options), /状态已改变|不存在/);
  f.users = [{ id: 'owner', username: 'owner', status: 'active', role: 'admin', isOwner: true }];
  await assert.rejects(runHub(f.pi, { action: 'admin_review', operation: 'remove', userId: 'owner' }, f.options), /管理员或所有者/);
  assert.equal(f.calls.some(call => call.path.endsWith('/reject-user') || call.path.endsWith('/remove-user')), false);
});

test('reject and remove call only their exact reviewed operation', async t => {
  const f = await fixture(t);
  const rejected = await runHub(f.pi, { action: 'admin_review', operation: 'reject', userId: 'pending-user' }, f.options);
  const appliedReject = await runHub(f.pi, { action: 'admin_reject', userId: 'pending-user', reviewToken: rejected.reviewToken, confirmed: true }, f.options);
  assert.equal(appliedReject.operation, 'reject');
  const removal = await runHub(f.pi, { action: 'admin_review', operation: 'remove', userId: 'active-user' }, f.options);
  const appliedRemove = await runHub(f.pi, { action: 'admin_remove', userId: 'active-user', reviewToken: removal.reviewToken, confirmed: true }, f.options);
  assert.equal(appliedRemove.operation, 'remove');
  assert.deepEqual(f.calls.filter(call => call.path.endsWith('-user')).map(call => call.path), ['/api/v1/hub/admin/reject-user', '/api/v1/hub/admin/remove-user']);
});

test('member snapshots omit unneeded fields and malformed membership data stops writes', async t => {
  const f = await fixture(t);
  f.pending = [{ id: 'pending-user', username: 'new-member', status: 'pending', role: 'member', lastIp: '127.0.0.1', tokenHash: 'synthetic-private-field' }];
  const snapshot = await runHub(f.pi, { action: 'admin_snapshot' }, f.options);
  assert.equal(Object.hasOwn(snapshot.pending[0], 'lastIp'), false);
  assert.equal(Object.hasOwn(snapshot.pending[0], 'tokenHash'), false);
  const review = await runHub(f.pi, { action: 'admin_review', operation: 'approve', userId: 'pending-user' }, f.options);
  const approve = { action: 'admin_approve', userId: 'pending-user', reviewToken: review.reviewToken, confirmed: true };
  await assert.rejects(runHub(f.pi, approve, { ...f.options, adminContext: async () => 'another-session' }), /已改变/);
  await assert.rejects(runHub(f.pi, approve, { ...f.options, adminContext: async () => { throw new Error('当前会话已改变'); } }), /当前会话已改变/);
  f.pending = [{ id: 'pending-user', username: 'new-member', status: 'active', role: 'member' }];
  await assert.rejects(runHub(f.pi, approve, f.options), /成员数据无效/);
  assert.equal(f.calls.some(call => call.path.endsWith('/approve-user')), false);
});
