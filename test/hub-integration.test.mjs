import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve, toNamespacedPath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { createSkillServer } from '../skill-engine.mjs';
import sharing from '../skill-sharing.cjs';

const entry = new URL('../main.js', import.meta.url);
const require = createRequire(entry);
const requireEngine = createRequire(join(process.env.MEMOS_TEST_ENGINE_ROOT, 'package.json'));
const engineEntry = requireEngine.resolve('@memtensor/memos-local-plugin');
const memos = await import(pathToFileURL(engineEntry));
const { HubServerRuntime } = await import(pathToFileURL(join(dirname(engineEntry), 'hub/server.js')));
const { saveRemoteConfig } = require('./remote.cjs');
const code = await readFile(entry, 'utf8');
const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };

function scoped(user, project) {
  const path = project ? resolve(project) : null;
  return createHash('sha256').update(JSON.stringify([user, process.platform === 'win32' && path ? path.toLowerCase() : path])).digest('hex');
}
const listen = (server) => new Promise((done) => server.listen(0, '127.0.0.1', done));
const closeServer = (server) => new Promise((done) => server.listening ? server.close(done) : done());

test('real plugin and pinned Hub share portable skills into isolated SQLite without model calls or history loss', async (t) => {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-hub-e2e-'));
  const databases = [];
  const pipelines = [];
  const cores = new Map();
  const servers = [];
  let skillClose;
  let entryUnload;
  let modelCalls = 0;
  t.after(async () => {
    await entryUnload?.();
    if (skillClose) await skillClose();
    for (const server of servers) await closeServer(server);
    for (const pipeline of pipelines) await pipeline.flush();
    for (const db of databases) db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const hubDb = memos.openDb({ filepath: toNamespacedPath(join(dir, 'hub.sqlite')), agent: 'pi-desktop' });
  databases.push(hubDb); memos.runMigrations(hubDb);
  const hubRepo = memos.makeRepos(hubDb).hub;
  const hub = new HubServerRuntime({ repo: hubRepo, config: { hub: { teamName: 'Integration fixture', teamToken: '{{SECRET_0si9voe4}}' } }, log });
  hub.owner = hub.ensureBootstrapAdmin();
  // Exercise the original handler but never its default 0.0.0.0 listener.
  const hubServer = createServer((req, res) => { void hub.handle(req, res).catch(() => { res.writeHead(500); res.end('{}'); }); });
  servers.push(hubServer); await listen(hubServer);
  const hubPort = hubServer.address().port;
  assert.equal(hubServer.address().address, '127.0.0.1');
  async function hubRequest(path, { payload, credential } = {}) {
    const response = await fetch(`http://127.0.0.1:${hubPort}/api/v1/hub${path}`, {
      method: payload ? 'POST' : 'GET', redirect: 'error',
      headers: { ...(payload ? { 'Content-Type': 'application/json' } : {}), ...(credential ? { Authorization: 'Bearer ' + credential } : {}) },
      body: payload && JSON.stringify(payload), signal: AbortSignal.timeout(7000),
    });
    return { status: response.status, data: await response.json() };
  }
  const token = 'e'.repeat(64);
  async function openEngine(namespace) {
    if (cores.has(namespace.profileId)) return cores.get(namespace.profileId).core;
    const home = memos.resolveHome('pi-desktop', join(dir, 'skills', namespace.profileId));
    await mkdir(home.dataDir, { recursive: true });
    const db = memos.openDb({ filepath: toNamespacedPath(home.dbFile), agent: 'pi-desktop' });
    databases.push(db); memos.runMigrations(db);
    const config = structuredClone(memos.DEFAULT_CONFIG);
    config.hub.enabled = false;
    config.algorithm.lightweightMemory.enabled = false;
    config.algorithm.retrieval.llmFilterEnabled = false;
    const noModel = async () => { modelCalls++; throw new Error('Sharing must not call a language model'); };
    const llm = { provider: 'host', model: 'blocked-fixture', canStream: false, complete: noModel, completeJson: noModel, stats: () => ({}), async close() {} };
    const vector = new Float32Array([1, 0, 0]);
    const embedder = { provider: 'local', model: 'fixture', dims: 3, dimension: 3, async embedOne() { return vector; }, async embedMany(texts) { return texts.map(() => vector); }, async embedManySettled(texts) { return texts.map(() => ({ status: 'fulfilled', value: vector })); }, stats: () => ({}), async close() {} };
    const repos = memos.makeRepos(db);
    const pipeline = memos.createPipeline({ agent: 'pi-desktop', home, config, db, repos, namespace, llm, reflectLlm: llm, embedder, log });
    pipelines.push(pipeline);
    const core = memos.createMemoryCore(pipeline, home, 'fixture', { namespace });
    await core.init(); cores.set(namespace.profileId, { core, db, repos, namespace });
    return core;
  }
  const skills = createSkillServer({ token, modelMode: 'host', modelQueue: { run() { throw new Error('Portable operations must bypass the model queue'); }, close() {} }, openEngine });
  skillClose = skills.close;
  await listen(skills.server);
  const skillPort = skills.server.address().port;
  const sessions = { a: { sessionId: 'a', projectId: 1, projectPath: join(dir, 'project-a') }, b: { sessionId: 'b', projectId: 2, projectPath: join(dir, 'project-b') } };
  const settings = { userId: 'hub-fixture-user', projectIsolation: true, skillLearning: true, skillFollowModel: true, skillPort, managerPort: 18807, remoteFeaturesEnabled: true, localMemoryPath: dir };
  const scopeA = scoped(settings.userId, sessions.a.projectPath);
  const scopeB = scoped(settings.userId, sessions.b.projectPath);
  let activeSession = 'a';
  const namespaceA = { agentKind: 'pi-desktop', profileId: scopeA };
  const original = sharing.makeImportedSkill({ content: { name: 'Reviewed local procedure', invocationGuide: 'Inspect before editing.', decisionGuidance: { preference: ['Verify the result.'], antiPattern: ['Never guess.'] } }, source: { endpoint: 'https://origin.example.test', hubInstanceId: 'origin-fixture', hubSkillId: 'origin-skill', sourceSkillId: 'origin-source', publisherId: 'origin-publisher', version: 1 } }, namespaceA);
  original.id = 'existing-local-id'; original.name = 'Reviewed local procedure';
  const coreA = await openEngine(namespaceA);
  await coreA.importBundle({ version: 1, skills: [original] });
  await mkdir(join(dir, 'skill-engine'), { recursive: true });
  await writeFile(join(dir, 'skill-engine', 'token'), token);
  const tools = new Map();
  const requests = [];
  const pi = { plugin: { getSettings: async () => settings, getDataPath: async () => dir },
    session: { get: async ({ sessionId }) => sessions[sessionId], getActive: async () => sessions[activeSession] },
    agent: { registerTool: async (tool) => tools.set(tool.name, tool), unregisterTool: async () => {} },
    net: { getCapabilities: async () => ({ fetchRedirectModes: ['error'] }), fetch: async (input) => {
      requests.push(input);
      const url = new URL(input.url);
      let destination;
      if (url.origin === 'https://hub.example.test' && url.pathname.startsWith('/base/')) {
        assert.equal(input.headers.Authorization, 'Bearer ' + hub.ownerToken);
        destination = 'http://127.0.0.1:' + hubPort + url.pathname.slice('/base'.length) + url.search;
      } else {
        assert.equal(url.origin, 'http://127.0.0.1:' + skillPort);
        assert.equal(input.headers.Authorization, 'Bearer ' + token);
        destination = input.url;
      }
      console.log('HUBTEST_FETCH', input.url); const response = await fetch(destination, { method: input.method, headers: input.headers, body: input.body, redirect: 'error', signal: AbortSignal.timeout(input.timeoutMs ?? 10000) });
      return { status: response.status, bodyText: await response.text() };
    } },
  };
  const remote = { memoryEnabled: false, memoryUrl: '', memoryAuth: 'bearer', hubEnabled: true, hubUrl: 'https://hub.example.test/base', hubToken: hub.ownerToken };
  const saved = await saveRemoteConfig(pi, remote);
  const sandbox = { module: { exports: {} }, require, pi, process, AbortSignal, URLSearchParams };
  runInNewContext(code, sandbox, { filename: entry.pathname });
  await sandbox.module.exports.onLoad(); entryUnload = sandbox.module.exports.onUnload;
  const panel = async (args, extra = {}) => {
    const plugin = sandbox.module.exports;
    const { revision } = await plugin.onPanelInvoke('memos.bootstrap');
    return plugin.onPanelInvoke('memos.hub', { ...args, expectedSessionId: activeSession, expectedRevision: revision, remoteRevision: saved.revision, ...extra });
  };
  const call = (args, sessionId = 'a') => { activeSession = sessionId; return panel(args, { confirmed: true }); };
  assert.equal((await call({ action: 'status' })).status, 'ready');
  assert.equal(cores.size, 1);
  const preview = await call({ action: 'preview_publish', skillId: original.id });
  await assert.rejects(panel({ action: 'publish', skillId: original.id, reviewToken: preview.reviewToken }), /确认/);
  assert.equal(hubRepo.listSharedSkills(10).length, 0);
  const published = await panel({ action: 'publish', skillId: original.id, reviewToken: preview.reviewToken, confirmed: true });
  assert.equal(published.verified, true);
  assert.equal(hubRepo.listSharedSkills(10).length, 1);
  const localDb = cores.get(scopeA).db.raw;
  localDb.prepare("INSERT INTO policies(id,owner_agent_kind,owner_profile_id,title,trigger,procedure,verification,boundary,status,created_at,updated_at) VALUES('local-policy','pi-desktop',?,'Label shelves','New arrivals','Check the section','Read the label','Local branch','active',1,2)").run(scopeA);
  localDb.prepare("INSERT INTO world_model(id,owner_agent_kind,owner_profile_id,title,body,status,created_at,updated_at) VALUES('local-world','pi-desktop',?,'Shelf layout','Orange labels mark returns','active',1,2)").run(scopeA);
  for (const [kind, id, keyword] of [['policy','local-policy','Check the section'],['world_model','local-world','Orange labels mark returns']]) {
    const input = { kind, id };
    const review = await call({ ...input, action:'memory_preview', operation:'publish' });
    assert.match(review.content.memory.content, new RegExp(keyword));
    assert.deepEqual(Object.keys(review.content.memory).sort(), ['content','kind','sourceAgent','sourceTraceId','summary']);
    const apply = { ...input, action:'memory_publish', reviewToken:review.reviewToken };
    await assert.rejects(panel(apply), /确认/);
    await assert.rejects(call(apply, 'b'), /HTTP 503|not found|找不到|重新预览/i);
    assert.equal(hubRepo.listSharedMemories(10).length, 0);
    if (kind === 'world_model') {
      localDb.exec("UPDATE world_model SET body='Changed after review' WHERE id='local-world'");
      await assert.rejects(call(apply), /重新预览/);
      assert.equal(hubRepo.listSharedMemories(10).length, 0);
      localDb.exec("UPDATE world_model SET body='Orange labels mark returns' WHERE id='local-world'");
    }
    const posted = await call(apply);
    assert.equal(posted.verified,true);
    await assert.rejects(call(apply), /已使用/);
    const [shared] = hubRepo.listSharedMemories(10);
    assert.equal(shared.kind,kind);
    assert.match(shared.content,new RegExp(keyword));
    const removal = await call({ ...input, action:'memory_preview', operation:'unpublish' });
    assert.equal((await call({ ...input, action:'memory_unpublish', reviewToken:removal.reviewToken })).verified,true);
    assert.equal(hubRepo.listSharedMemories(10).length,0);
  }
  const listed = await call({ action: 'list' });
  assert.equal(listed.skills[0].hubSkillId, published.hubSkillId);
  const peer = await call({ action: 'get', hubSkillId: published.hubSkillId }, 'b');
  assert.equal(peer.destinationScope, scopeB);
  const imported = await call({ action: 'pull', hubSkillId: published.hubSkillId, reviewToken: peer.reviewToken }, 'b');
  assert.equal(imported.status, 'candidate'); assert.equal(imported.imported, true);
  assert.match(imported.id, /^hub-[a-f0-9]{64}$/);
  assert.notEqual(imported.id, original.id);
  const b = cores.get(scopeB);
  const local = await b.core.getSkill(imported.id, { namespace: b.namespace });
  assert.equal(local.ownerProfileId, scopeB); assert.equal(local.trialsAttempted, 0);
  assert.match(local.invocationGuide, /Verify the result[.]/);
  assert.match(local.invocationGuide, /Never guess[.]/);
  const now = Date.now();
  const owner = { ownerAgentKind: 'pi-desktop', ownerProfileId: scopeB, ownerWorkspaceId: null };
  b.repos.sessions.upsert({ id: 'trial-session', agent: 'pi-desktop', ...owner, startedAt: now, lastSeenAt: now });
  b.repos.episodes.insert({ id: 'trial-episode', sessionId: 'trial-session', ...owner, startedAt: now, endedAt: now, traceIds: [], status: 'closed' });
  b.repos.skillTrials.createPending({ id: 'existing-trial', ...owner, skillId: imported.id, sessionId: 'trial-session', episodeId: 'trial-episode', traceId: null, turnId: 1, toolCallId: 'fixture-call', status: 'pending', createdAt: now, resolvedAt: null, evidence: {} });
  b.repos.skillTrials.resolve('existing-trial', 'pass', now, { reason: 'Existing local trial' });
  await b.core.getSkill(imported.id, { namespace: b.namespace, recordUse: true });
  await b.core.archiveSkill(imported.id, 'Preserve the existing review decision');
  const trialsBefore = b.db.prepare('SELECT COUNT(*) AS count FROM skill_trials').get().count;
  assert.ok(trialsBefore > 0);
  const again = await call({ action: 'get', hubSkillId: published.hubSkillId }, 'b');
  const duplicate = await call({ action: 'pull', hubSkillId: published.hubSkillId, reviewToken: again.reviewToken }, 'b');
  assert.equal(duplicate.alreadyPresent, true); assert.equal(duplicate.id, imported.id); assert.equal(duplicate.status, 'archived');
  assert.equal(b.db.prepare('SELECT COUNT(*) AS count FROM skill_trials').get().count, trialsBefore);
  const ownPreview = await call({ action: 'get', hubSkillId: published.hubSkillId });
  const ownCopy = await call({ action: 'pull', hubSkillId: published.hubSkillId, reviewToken: ownPreview.reviewToken });
  assert.notEqual(ownCopy.id, imported.id); assert.notEqual(ownCopy.id, original.id);
  assert.equal((await coreA.getSkill(original.id, { namespace: namespaceA })).invocationGuide, original.invocationGuide);
  console.log('HUB_SCOPE_SETUP');
  settings.projectIsolation = false;
  const sharedPreview = await call({ action: 'get', hubSkillId: published.hubSkillId }, 'b');
  console.log('HUB_SCOPE_SHARED_PREVIEW');
  assert.equal(sharedPreview.destinationScope, scoped(settings.userId, null));
  const sharedImport = await call({ action: 'pull', hubSkillId: published.hubSkillId, reviewToken: sharedPreview.reviewToken }, 'a');
  console.log('HUB_SCOPE_SHARED_IMPORT');
  assert.notEqual(sharedImport.id, imported.id);
  settings.projectIsolation = true;
  console.log('HUB_SCOPE_RESTORED');
  await call({ action: 'unpublish', skillId: original.id }, 'b');
  assert.equal(hubRepo.listSharedSkills(10).length, 1);
  assert.equal((await call({ action: 'unpublish', skillId: original.id })).accepted, true);
  console.log('HUB_UNPUBLISHED');
  assert.equal(hubRepo.listSharedSkills(10).length, 0);
  assert.ok(await b.core.getSkill(imported.id, { namespace: b.namespace }));
  settings.skillLearning = false;
  const teamToken = hub.teamToken;
  const joinMember = async username => {
    const response = await hubRequest('/join', { payload: { username, teamToken } });
    assert.equal(response.status, 200);
    assert.equal(response.data.status, 'pending');
    return response.data.userId;
  };
  const pendingId = await joinMember('new-member');
  const rejectedId = await joinMember('reject-candidate');
  const adminSnapshot = await call({ action: 'admin_snapshot' });
  assert.equal(adminSnapshot.role, 'hub_admin');
  assert.deepEqual(adminSnapshot.pending.map(user => user.id).sort(), [pendingId, rejectedId].sort());
  assert.equal(adminSnapshot.users.find(user => user.id === hub.ownerUserId).isOwner, true);
  assert.equal((await hubRequest('/admin/users')).status, 401);
  await assert.rejects(call({ action: 'admin_review', operation: 'remove', userId: hub.ownerUserId }), /管理员或所有者/);
  const approval = await call({ action: 'admin_review', operation: 'approve', userId: pendingId });
  assert.equal(approval.user.name, 'new-member');
  const applyApproval = { action: 'admin_approve', userId: pendingId, reviewToken: approval.reviewToken };
  await assert.rejects(call(applyApproval, 'b'), /已改变/);
  assert.equal(hubRepo.getUser(pendingId).status, 'pending');
  const approved = await call(applyApproval);
  assert.equal(approved.tokenShownOnce, true);
  await assert.rejects(call(applyApproval), /已改变|已不存在|已使用/);
  const member = { credential: approved.memberToken };
  assert.equal((await hubRequest('/me', member)).data.id, pendingId);
  assert.equal((await hubRequest('/admin/users', member)).status, 403);
  const contribution = await hubRequest('/skills/publish', { ...member, payload: { metadata: { id: 'owned-skill', name: 'Member contribution' }, bundle: { invocationGuide: 'Review the result.' } } });
  assert.equal(contribution.status, 200);
  assert.equal(hubRepo.listSharedSkills(10).length, 1);
  const rejection = await call({ action: 'admin_review', operation: 'reject', userId: rejectedId });
  const rejected = await call({ action: 'admin_reject', userId: rejectedId, reviewToken: rejection.reviewToken });
  assert.equal(rejected.operation, 'reject');
  const removal = await call({ action: 'admin_review', operation: 'remove', userId: pendingId });
  const removed = await call({ action: 'admin_remove', userId: pendingId, reviewToken: removal.reviewToken });
  assert.equal(removed.operation, 'remove');
  assert.equal((await hubRequest('/me', member)).status, 401);
  await assert.rejects(call({ action: 'preview_publish', skillId: original.id }), /开启/);
  assert.equal(hubRepo.listSharedSkills(10).length, 0);
  await closeServer(hubServer);
  databases.splice(databases.indexOf(hubDb), 1);
  hubDb.close();
  const reopened = memos.openDb({ filepath: toNamespacedPath(join(dir, 'hub.sqlite')), agent: 'pi-desktop' });
  databases.push(reopened);
  const reopenedRepo = memos.makeRepos(reopened).hub;
  assert.equal(reopenedRepo.getUser(pendingId).status, 'removed');
  assert.equal(reopenedRepo.getUser(rejectedId).status, 'rejected');
  assert.equal(reopenedRepo.getUser(hub.ownerUserId).role, 'admin');
  assert.equal(reopenedRepo.listSharedSkills(10).length, 0);
  const changed = await saveRemoteConfig(pi, remote);
  assert.notEqual(changed.revision, saved.revision);
  await assert.rejects(panel({ action: 'status' }, { confirmed: true }), /连接已改变/);
  assert.equal(modelCalls, 0);
  assert.ok(requests.every((input) => !/heartbeat|manifest|memories[/]batch/.test(input.url)));
});
