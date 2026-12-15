import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { spawn } from 'node:child_process';

const entry = new URL('../main.js', import.meta.url);
const require = createRequire(entry);
const local = require('./local-memory.cjs');
const { saveRemoteConfig } = require('./remote.cjs');
const { createBackupScheduler, targetConfig } = require('./scheduled-backup.cjs');
const config = { memoryEnabled: true, memoryUrl: 'https://memory.example.test', memoryToken: 'fixture-token-for-test', hubEnabled: false, hubUrl: '' };
const json = (data, status = 200) => ({ status, bodyText: JSON.stringify(data) });
const modelKey = 'fixture/model';
const owner = { ownerAgentKind: 'hermes', ownerProfileId: 'qa' };

async function fixture(t, extras = {}) {
  const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-feature-entry-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  local.initialize(directory);
  const settings = { localMemoryPath: directory, userId: 'fixture', projectIsolation: false, sessionIsolation: true, libraryNames: 'notes' };
  const session = { sessionId: 'a', projectPath: null };
  const tools = new Map();
  const network = [];
  const models = [];
  const pi = {
    plugin: { getSettings: async () => ({ ...settings }), setSettings: async next => Object.assign(settings, next), getDataPath: async () => directory },
    session: { get: async ({ sessionId }) => ({ ...session, sessionId }), getActive: async () => ({ ...session }) },
    models: { list: async () => [{ key: modelKey, label: 'Fixture' }] },
    agent: { registerTool: async tool => tools.set(tool.name, tool), unregisterTool: async () => {}, complete: async input => {
      models.push(input);
      return { modelKey, text: extras.reply ?? 'Sourced answer [1].' };
    } },
    net: { getCapabilities: async () => ({ fetchRedirectModes: ['error'] }), fetch: async input => {
      network.push(input);
      if (input.url.endsWith('/openapi.json')) return json({ openapi: '3.1.0', paths: Object.fromEntries(['add','search','get_memory','feedback'].map(name => ['/product/' + name, { post: {} }])) });
      const body = JSON.parse(input.body);
      return json({ code: 200, data: { text_mem: [{ cube_id: body.mem_cube_id, total_nodes: 1, memories: [{ id: 'historical', memory: 'historical content' }] }] } });
    } },
  };
  const sandbox = { module: { exports: {} }, require, pi, AbortSignal, AbortController, Buffer, process };
  runInNewContext(await readFile(entry, 'utf8'), sandbox, { filename: entry.pathname });
  const plugin = sandbox.module.exports;
  await plugin.onLoad();
  t.after(() => plugin.onUnload());
  const agent = (args, sessionId = session.sessionId) => tools.get('memory').execute(args, { sessionId });
  async function panel(channel, args, fixed) {
    const { revision } = fixed ?? await plugin.onPanelInvoke('memos.bootstrap');
    return plugin.onPanelInvoke(channel, { expectedSessionId: session.sessionId, expectedRevision: revision, ...args });
  }
  async function job(args) {
    const { jobId } = await panel('memos.memory', { ...args, confirmed: true });
    for (let attempt = 0; attempt < 25; attempt++) {
      const result = await panel('memos.modelResult', { id: jobId });
      if (result.state === 'completed') return result.result;
      if (result.state === 'failed') throw new Error(result.message);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('Model job did not complete');
  }
  return { pi, plugin, settings, directory, session, network, models, agent, panel, job };
}

test('skill maintenance checks the panel revision and forwards the reviewed embedding revision', async t => {
  const f = await fixture(t);
  const skillDirectory = join(f.directory, 'skill-engine');
  await mkdir(skillDirectory);
  await writeFile(join(skillDirectory, 'token'), 'a'.repeat(64));
  f.settings.skillLearning = true;
  f.pi.net.fetch = async request => {
    assert.ok(request.url.endsWith('/v1/skills'));
    f.network.push(JSON.parse(request.body));
    return json({ result: { id: 'vector-job' } });
  };
  const input = { action: 'embedding_start', mode: 'rebuild', embeddingRevision: 'b'.repeat(64) };
  await assert.rejects(f.panel('memos.skills', input), /确认/);
  await assert.rejects(f.panel('memos.skills', { ...input, confirmed: true }, { revision: 'stale-panel' }), /本地设置已改变/);
  assert.equal(f.network.length, 0);
  assert.equal((await f.panel('memos.skills', { ...input, confirmed: true })).id, 'vector-job');
  assert.equal(f.network.length, 1);
  assert.equal(f.network[0].confirmed, true);
  assert.deepEqual(f.network[0].args, { mode: 'rebuild', expectedRevision: input.embeddingRevision });
});

test('panel host recovery binds the reviewed connection to a single task and keeps old hosts disabled', async t => {
  const f = await fixture(t);
  await mkdir(join(f.directory, 'skill-engine'));
  await writeFile(join(f.directory, 'skill-engine', 'token'), 'a'.repeat(64));
  f.settings.skillLearning = true; f.settings.skillFollowModel = true;
  const snapshot = { episodeId: 'task', revision: 'b'.repeat(64), traceCount: 1, canRecover: true,
    connection: { mode: 'host', revision: 'c'.repeat(64), models: [{ purpose: '嵌入', model: 'synthetic', endpoint: 'https://embedding.example.test/v1/embeddings' }] } };
  f.pi.net.fetch = async request => {
    const body = JSON.parse(request.body); f.network.push(body);
    return json({ result: body.action === 'recovery_review' ? snapshot : { lastAttempt: { status: 'scored' } } });
  };
  assert.equal((await f.panel('memos.skills', { action: 'recovery_review', episodeId: 'task' })).connection, null);
  let previews = 0;
  f.pi.agent.reviewCompletion = async input => {
    previews++; assert.equal(input.sessionId, 'a');
    return { protocolVersion: 1, revision: 'd'.repeat(64), sessionId: 'a', modelKey, providerName: 'Synthetic', endpoint: 'https://models.example.test/v1', expiresAt: Date.now() + 240000 };
  };
  const reviewed = await f.panel('memos.skills', { action: 'recovery_review', episodeId: 'task' });
  assert.equal(previews, 1); assert.equal(f.models.length, 0);
  assert.equal(reviewed.connection.models.length, 2);
  const run = { action: 'recovery_run', episodeId: 'task', recordRevision: snapshot.revision, connectionRevision: reviewed.connection.revision };
  await assert.rejects(f.panel('memos.skills', run), /确认/);
  assert.equal(f.network.filter(row => row.action === 'recovery_run').length, 0);
  async function finish(jobId) {
    let job;
    for (let i = 0; i < 30; i++) {
      job = await f.panel('memos.modelResult', { id: jobId });
      if (job.state !== 'pending') return job;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('Unfinished recovery fixture');
  }
  const job = await finish((await f.panel('memos.skills', { ...run, confirmed: true })).jobId);
  assert.equal(job.state, 'completed');
  const [sent] = f.network.filter(row => row.action === 'recovery_run');
  assert.equal(sent.args.connectionRevision, snapshot.connection.revision);
  assert.equal(sent.recoveryReview.reviewId, 'd'.repeat(64));
  assert.equal(sent.recoveryReview.sessionId, 'a');
  assert.equal(sent.recoveryReview.scope, sent.scope);
  const repeated = await finish((await f.panel('memos.skills', { ...run, confirmed: true })).jobId);
  assert.equal(repeated.state, 'failed');
  assert.equal(f.network.filter(row => row.action === 'recovery_run').length, 1);
});

test('REST opt-in stays separate from local reads and writes, and a pulled page requires a second approval', async t => {
  const f = await fixture(t);
  const saved = await saveRemoteConfig(f.pi, config);
  const target = { remoteRevision: saved.revision, userId: 'original-user', cubeId: 'original-cube', library: 'notes' };
  await assert.rejects(f.panel('memos.remote', { ...target, action: 'pull', confirmed: true }), { code: 'REMOTE_DISABLED' });
  assert.equal(f.network.length, 0);
  await assert.rejects(f.panel('memos.remoteSettings', { action: 'save', enabled: true, remoteRevision: saved.revision, ...config }), /确认/);
  const enabled = await f.panel('memos.remoteSettings', { action: 'save', enabled: true, remoteRevision: saved.revision, ...config, confirmed: true });
  assert.equal(enabled.memoryTokenConfigured, true);
  assert.equal(enabled.memoryToken, undefined);
  await f.agent({ action: 'remember', text: 'local data' });
  assert.equal((await f.agent({ action: 'search', text: 'local' })).memories.length, 1);
  assert.equal(f.network.length, 0);
  await assert.rejects(f.panel('memos.remote', { ...target, action: 'pull', confirmed: true }), { code: 'CONNECTION_CHANGED' });
  const pull = await f.panel('memos.remote', { ...target, remoteRevision: enabled.revision, action: 'pull', confirmed: true });
  assert.equal(pull.memories[0].memoryId, 'historical');
  assert.equal((await f.agent({ action: 'list', library: 'notes' })).total, 0);
  const input = { content: pull.content, library: 'notes' };
  assert.equal((await f.panel('memos.memory', { ...input, action: 'preview_snapshot' })).added, 1);
  await assert.rejects(f.panel('memos.memory', { ...input, action: 'import_snapshot' }), /确认/);
  assert.equal((await f.panel('memos.memory', { ...input, action: 'import_snapshot', confirmed: true })).added, 1);
  assert.equal((await f.panel('memos.memory', { ...input, action: 'import_snapshot', confirmed: true })).skipped, 1);
  assert.equal((await f.agent({ action: 'list', library: 'notes' }, 'b')).total, 0);
  assert.equal(f.network.length, 1);
});

test('native REST Cube creation and scheduler reads preserve the selected owner and never write the local library', async t => {
  const f = await fixture(t);
  const saved = await saveRemoteConfig(f.pi, config);
  const enabled = await f.panel('memos.remoteSettings', { action: 'save', enabled: true, remoteRevision: saved.revision, ...config, confirmed: true });
  const input = { remoteRevision: enabled.revision, userId: 'owner-用户', cubeId: 'new-cube' };
  let queueOwner = input.userId, queueStatus = 200;
  f.pi.net.fetch = async request => {
    f.network.push(request);
    const url = new URL(request.url);
    const route = url.pathname;
    if (route === '/product/create_cube') {
      assert.equal(request.method, 'POST');
      assert.deepEqual(JSON.parse(request.body), { owner_id: input.userId, cube_id: input.cubeId, cube_name: 'Research' });
      return json({ code: 200, data: JSON.parse(request.body) });
    }
    assert.equal(request.method, 'GET');
    assert.equal(url.searchParams.get('user_id'), input.userId);
    assert.equal(request.redirect, 'error');
    if (route === '/product/scheduler/status') {
      assert.equal(url.searchParams.get('task_id'), 'queue-task');
      return json({ code: 200, data: [{ task_id: 'queue-task', status: 'waiting' }] });
    }
    assert.equal(route, '/product/scheduler/task_queue_status');
    if (queueStatus !== 200) return json({ code: queueStatus, data: null }, queueStatus);
    return json({ code: 200, data: { user_id: queueOwner, pending_tasks_count: 1, remaining_tasks_count: 2 } });
  };
  const create = { ...input, action: 'create_cube', text: 'Research' };
  await assert.rejects(f.panel('memos.remote', create), /确认/);
  await assert.rejects(f.panel('memos.remote', { ...create, text: '', confirmed: true }), /Cube 名称/);
  assert.equal(f.network.length, 0);
  const created = await f.panel('memos.remote', { ...create, confirmed: true });
  assert.equal(created.created, true);
  assert.equal(created.ownerId, input.userId);
  const status = { action: 'scheduler_status', remoteRevision: enabled.revision, userId: input.userId, memoryId: 'queue-task', confirmed: true };
  const tasks = await f.panel('memos.remote', status);
  assert.deepEqual(tasks.tasks, [{ id: 'queue-task', status: 'waiting' }]);
  assert.equal(tasks.queued, 2);
  assert.equal(f.network.length, 3);
  queueOwner = 'other-user';
  await assert.rejects(f.panel('memos.remote', status), /与选定用户不符/);
  for (const httpStatus of [404, 503]) {
    queueStatus = httpStatus;
    const unavailable = await f.panel('memos.remote', status);
    assert.deepEqual(unavailable.tasks, tasks.tasks);
    assert.deepEqual(unavailable.queueUnavailable, { httpStatus });
    assert.equal(unavailable.pending, null);
    assert.equal(unavailable.queued, null);
  }
  queueStatus = 403;
  await assert.rejects(f.panel('memos.remote', status), /HTTP 403/);
  assert.equal((await f.agent({ action: 'list' })).total, 0);
});

test('explicit Chat sends only selected scoped matches to the selected model', async t => {
  const f = await fixture(t);
  await f.agent({ action: 'remember', text: 'case-local' });
  await f.agent({ action: 'remember', text: 'case-other-session' }, 'b');
  await f.agent({ action: 'remember', text: 'case-other-library', library: 'notes' });
  const input = { action: 'chat', text: 'What happened?', query: 'case', modelKey };
  await assert.rejects(f.panel('memos.memory', input), /确认/);
  const result = await f.job(input);
  assert.equal(result.sources.length, 1);
  assert.equal(f.models[0].includeSessionContext, false);
  assert.match(f.models[0].messages[0].content, /case-local/);
  assert.doesNotMatch(f.models[0].messages[0].content, /case-other/);
  assert.equal(f.network.length, 0);
});

test('experience preview does not write and saved candidates support tool and skill categories', async t => {
  const f = await fixture(t, { reply: JSON.stringify([{ kind: 'tool', text: 'Useful command output' }, { kind: 'skill', text: 'Reusable instruction' }]) });
  const { items } = await f.job({ action: 'extract_experience', modelKey, text: 'Task material' });
  assert.equal(items.length, 2);
  assert.equal((await f.agent({ action: 'list', kind: 'tool' })).total, 0);
  await assert.rejects(f.panel('memos.memory', { action: 'save_experience', items }), /确认/);
  await f.panel('memos.memory', { action: 'save_experience', items, confirmed: true });
  assert.equal((await f.agent({ action: 'list', kind: 'tool' })).total, 1);
  assert.equal((await f.agent({ action: 'list', kind: 'skill' })).total, 1);
});

test('upstream preview and restore select one source and import archived content into trash', async t => {
  const f = await fixture(t);
  const content = JSON.stringify({ version: 1, exportedAt: 100, traces: [
    { id: 'trace-1', ...owner, ts: 1, userText: 'selected conversation' },
    { id: 'trace-2', ...owner, ownerProfileId: 'other', ts: 1, userText: 'other conversation' },
  ], policies: [], worldModels: [], skills: [{ id: 'skill-1', ...owner, createdAt: 2, updatedAt: 3, status: 'archived', name: 'Old skill', invocationGuide: 'Guide' }] });
  const { owners } = await f.panel('memos.memory', { action: 'preview_snapshot', content });
  assert.equal(owners.length, 2);
  const input = { content, upstreamOwner: owners.find(row => row.profile === 'qa').id, library: 'notes' };
  const preview = candidate => f.panel('memos.memory', { action: 'preview_snapshot', ...candidate });
  const commit = candidate => f.panel('memos.memory', { action: 'import_snapshot', ...candidate, confirmed: true });
  const reviewed = await preview(input);
  assert.equal(reviewed.added, 2);
  assert.match(reviewed.importRevision, /^[a-f0-9]{64}$/);
  const approved = { ...input, importRevision: reviewed.importRevision };
  await assert.rejects(commit(input), /先预览/);
  await assert.rejects(commit({ ...approved, content: content.replace('selected conversation', 'changed conversation') }), /重新预览/);
  await assert.rejects(commit({ ...approved, upstreamOwner: owners.find(row => row.profile === 'other').id }), /重新预览/);
  await assert.rejects(commit({ ...approved, library: 'default' }), /重新预览/);
  f.session.sessionId = 'b';
  await assert.rejects(commit(approved), /重新预览/);
  assert.equal((await f.agent({ action: 'list', library: 'notes' })).total, 0);
  f.session.sessionId = 'a';
  assert.equal((await f.agent({ action: 'list', library: 'notes' })).total, 0);
  const subset = { ...input, content: JSON.stringify({ ...JSON.parse(content), skills: [] }) };
  assert.equal((await commit({ ...subset, importRevision: (await preview(subset)).importRevision })).added, 1);
  await assert.rejects(commit(approved), /重新预览/);
  assert.equal((await f.agent({ action: 'list_trash', library: 'notes', kind: 'skill' })).total, 0);
  const refreshed = await preview(input);
  assert.equal(refreshed.skipped, 1);
  assert.equal((await commit({ ...input, importRevision: refreshed.importRevision })).added, 1);
  assert.equal((await f.agent({ action: 'search', library: 'notes', text: 'other conversation' })).memories.length, 0);
  assert.equal((await f.agent({ action: 'list_trash', library: 'notes', kind: 'skill' })).total, 1);
  assert.equal((await f.agent({ action: 'list' })).total, 0);
});

test('two separate loopback clients use only the grants created by the plugin panel', { timeout: 12000 }, async t => {
  const f = await fixture(t);
  const admin = (action, args = {}) => f.panel('memos.platform', { action, ...args, confirmed: true });
  await f.agent({ action: 'remember', library: 'notes', text: 'notes only' });
  await f.agent({ action: 'remember', text: 'default only' });
  const before = await admin('sharing_status');
  assert.equal(before.running, false);
  await assert.rejects(f.panel('memos.platform', { action: 'sharing_start', port: 0 }), /确认/);
  const notes = await admin('clients_create', { name: 'reader', libraries: ['notes'] });
  const regular = await admin('clients_create', { name: 'writer', libraries: ['default'], permissions: ['read', 'append'] });
  const starts = await Promise.allSettled([admin('sharing_start', { port: 0 }), admin('sharing_start', { port: 0 })]);
  const successes = starts.filter(result => result.status === 'fulfilled');
  assert.equal(successes.length, 1);
  const { endpoint } = successes[0].value;
  assert.match(endpoint, /^http:[/][/]127[.]0[.]0[.]1:[0-9]+[/]v1[/]memory$/);

  async function runClient() {
    const { readFileSync } = require('node:fs');
    const { token, endpoint, mode } = JSON.parse(readFileSync(0, 'utf8'));
    const ask = input => fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ grant: 0, ...input }), signal: AbortSignal.timeout(2500), redirect: 'error',
    });
    const list = await ask({ action: 'list' });
    const { result } = await list.json();
    const append = mode === 'read' ? null : (await ask({ action: 'append', text: 'writer content' })).status;
    process.stdout.write(JSON.stringify({ pid: process.pid, status: list.status, texts: result?.memories.map(row => row.text), append }));
  }
  async function client(token, mode) {
    const script = '(' + runClient.toString() + ')().catch(() => { process.exitCode = 1; });';
    const child = spawn(process.execPath, ['-e', script], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const exited = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    const output = Array.fromAsync(child.stdout);
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ token, endpoint, mode }));
    const [code, bytes] = await Promise.all([exited, output]);
    assert.equal(code, 0);
    return JSON.parse(Buffer.concat(bytes));
  }
  const [reader, writer] = await Promise.all([client(notes.token, 'reader'), client(regular.token, 'writer')]);
  assert.notEqual(reader.pid, writer.pid);
  assert.deepEqual(reader.texts, ['notes only']);
  assert.equal(reader.append, 403);
  assert.deepEqual(writer.texts, ['default only']);
  assert.equal(writer.append, 200);
  assert.equal((await f.agent({ action: 'list', library: 'notes' })).total, 1);
  assert.equal((await f.agent({ action: 'list' })).total, 2);
  await admin('clients_revoke', { clientId: notes.id });
  const [revoked, stillAllowed] = await Promise.all([client(notes.token, 'read'), client(regular.token, 'read')]);
  assert.equal(revoked.status, 401);
  assert.equal(stillAllowed.status, 200);
  assert.equal((await admin('sharing_stop')).running, false);
  await assert.rejects(fetch(endpoint, { signal: AbortSignal.timeout(1500) }));
});

test('daily snapshot keeps its saved binding and updates once per local day', async t => {
  const f = await fixture(t);
  const ownerKey = 'a'.repeat(64);
  const target = { localMemoryPath: f.directory, scope: ownerKey, cubeId: 'pi-session-' + ownerKey, library: 'notes' };
  local.withLocalStore(f.directory, { write: true }, db => local.add(db, target, 'daily contents'));
  f.settings.scheduledBackup = JSON.stringify(targetConfig(target, '00:00'));
  const scheduler = createBackupScheduler(f.pi);
  t.after(() => scheduler.stop());
  scheduler.start();
  // Let the immediate tick settle, then prove a second tick keeps the same snapshot.
  await new Promise(resolve => setTimeout(resolve, 20));
  const first = await scheduler.status(f.settings, target);
  assert.ok(first.lastBackup);
  assert.match((await scheduler.download(target)).content, /daily contents/);
  await scheduler.runDue();
  assert.equal((await scheduler.status(f.settings, target)).lastBackup, first.lastBackup);
  const other = { ...target, library: 'default' };
  assert.equal((await scheduler.status(f.settings, other)).anotherScope, true);
  await assert.rejects(scheduler.download(other), /没有定时快照/);
});

test('vision descriptions are sent to the configured loopback only and stored as scoped knowledge', async t => {
  const f = await fixture(t);
  const image = Buffer.from('89504e470d0a1a0a000000', 'hex');
  f.session.projectPath = f.directory;
  f.session.projectId = 4;
  f.pi.workspace = { get: async () => ({ path: f.directory }) };
  f.pi.fs = { readRange: async () => ({ bytes: image, totalSize: image.length }) };
  f.pi.net.getCapabilities = async () => ({ fetchRedirectModes: ['error'], binaryResponseBody: true, maxResponseBodyBytes: 1048576 });
  f.pi.net.fetch = async input => {
    assert.equal(input.url, 'http://127.0.0.1:9911/v1/chat/completions');
    assert.equal(input.redirect, 'error');
    const body = JSON.parse(input.body);
    assert.equal(body.model, 'local-vision');
    assert.match(body.messages[0].content[1].image_url.url, /^data:image\/png;base64,/);
    const response = JSON.stringify({ choices: [{ message: { content: '识别的画面文字' } }] });
    return { status: 200, bodyBase64: Buffer.from(response).toString('base64') };
  };
  await f.panel('memos.vision', { action: 'save', port: 9911, model: 'local-vision', confirmed: true });
  const options = { action: 'import_file', path: 'image.png', describeImage: true };
  await assert.rejects(f.panel('memos.memory', options), /确认/);
  assert.equal((await f.panel('memos.memory', { ...options, confirmed: true })).stored, 1);
  assert.equal((await f.agent({ action: 'search', kind: 'knowledge', text: '画面文字' })).memories.length, 1);
  assert.equal((await f.agent({ action: 'search', kind: 'knowledge', text: '画面文字' }, 'b')).memories.length, 0);
});

test('selected model services import images and embed only scoped search candidates', async t => {
  const f = await fixture(t);
  const image = Buffer.from('89504e470d0a1a0a000000', 'hex');
  f.session.projectPath = f.directory;
  f.session.projectId = 4;
  f.pi.workspace = { get: async () => ({ path: f.directory }) };
  f.pi.fs = { readRange: async () => ({ bytes: image, totalSize: image.length }) };
  f.pi.net.getCapabilities = async () => ({ fetchRedirectModes: ['error'], binaryResponseBody: true, maxResponseBodyBytes: 1048576 });
  const endpoint = 'https://models.example.test/v1';
  const apiKey = ['sample', 'model', 'credential'].join('-');
  const send = (feature, action, values = {}) => f.panel('memos.modelConnection', { feature, action, ...values });
  f.pi.net.fetch = async request => {
    f.network.push(request);
    assert.equal(request.headers.Authorization, 'Bearer ' + apiKey);
    assert.equal(request.redirect, 'error');
    let data;
    if (request.url === endpoint + '/models') {
      assert.equal(request.method, 'GET');
      data = { data: [{ id: 'selected-vision' }, { id: 'selected-embedding' }] };
    } else if (request.url === endpoint + '/chat/completions') {
      const payload = JSON.parse(request.body);
      assert.equal(payload.model, 'selected-vision');
      assert.equal(payload.messages[0].content[1].image_url.url, 'data:image/png;base64,' + image.toString('base64'));
      data = { choices: [{ message: { content: '视觉归档内容' } }] };
    } else {
      assert.equal(request.url, endpoint + '/embeddings');
      const payload = JSON.parse(request.body);
      assert.equal(payload.model, 'selected-embedding');
      assert.deepEqual(payload.input, ['查找文档', '允许检索的记忆']);
      data = { model: payload.model, data: payload.input.map((_, index) => ({ index, embedding: [1, 0] })) };
    }
    return { status: 200, bodyBase64: Buffer.from(JSON.stringify(data)).toString('base64') };
  };
  const input = { endpoint, apiKey, connectionRevision: '' };
  await assert.rejects(send('vision', 'list', input), /确认/);
  assert.equal(f.network.length, 0);
  assert.deepEqual(await send('vision', 'list', { ...input, confirmed: true }), ['selected-vision', 'selected-embedding']);
  const vision = await send('vision', 'save', { ...input, model: 'selected-vision', confirmed: true });
  const embedding = await send('embedding', 'save', { ...input, model: 'selected-embedding', confirmed: true });
  assert.equal(vision.apiKeyConfigured, true);
  assert.equal(Object.hasOwn(vision, 'apiKey'), false);
  assert.deepEqual(await send('embedding', 'get'), embedding);
  const importArgs = { action: 'import_file', path: 'image.png', describeImage: true, connectionRevision: vision.revision };
  await assert.rejects(f.panel('memos.memory', importArgs), /确认/);
  assert.equal((await f.panel('memos.memory', { ...importArgs, confirmed: true })).stored, 1);
  assert.equal((await f.agent({ action: 'search', kind: 'knowledge', text: '视觉归档' })).memories.length, 1);
  await f.agent({ action: 'remember', text: '允许检索的记忆' });
  await f.agent({ action: 'remember', text: '不同库的记忆', library: 'notes' });
  await f.agent({ action: 'remember', text: '不同会话的记忆' }, 'b');
  const searchArgs = { action: 'search', text: '查找文档', searchMode: 'semantic', connectionRevision: embedding.revision };
  await assert.rejects(f.agent(searchArgs), /管理面板/);
  await assert.rejects(f.panel('memos.memory', searchArgs), /确认/);
  assert.equal((await f.job(searchArgs)).memories[0].text, '允许检索的记忆');
  await send('embedding', 'save', { ...input, connectionRevision: embedding.revision, model: 'another-model', confirmed: true });
  await assert.rejects(f.job(searchArgs), /改变|过期|重新/);
  assert.equal(f.network.length, 3);
});

test('explicit REST delete sends only the selected ID after a scoped read and verifies its absence', async t => {
  const f = await fixture(t);
  f.settings.remoteFeaturesEnabled = true;
  const saved = await saveRemoteConfig(f.pi, config);
  let deleted = false;
  f.pi.net.fetch = async input => {
    f.network.push(input);
    const data = JSON.parse(input.body);
    if (input.url.endsWith('/delete_memory')) {
      assert.deepEqual(data.memory_ids, ['historical']);
      assert.deepEqual(data.writable_cube_ids, ['original-cube']);
      deleted = true;
      return json({ code: 200, data: { status: 'success' } });
    }
    const memories = deleted ? [] : [{ id: 'historical', memory: 'historical content' }];
    return json({ code: 200, data: { text_mem: [{ cube_id: 'original-cube', total_nodes: memories.length, memories }],
      pref_mem: [{ cube_id: 'original-cube', total_nodes: 0, memories: [] }] } });
  };
  const args = { action: 'delete', memoryId: 'historical', userId: 'original-user', cubeId: 'original-cube', remoteRevision: saved.revision };
  await assert.rejects(f.panel('memos.remote', args), /确认/);
  assert.equal(f.network.length, 0);
  assert.equal((await f.panel('memos.remote', { ...args, confirmed: true })).deleted, true);
  assert.equal(f.network.length, 3);
});

test('mixed search sends the selected Cube combination to the upstream searcher and preserves all result types', async t => {
  const f = await fixture(t);
  const saved = await saveRemoteConfig(f.pi, config);
  const enabled = await f.panel('memos.remoteSettings', { action: 'save', enabled: true, remoteRevision: saved.revision, ...config, confirmed: true });
  let misplaced = false;
  f.pi.net.fetch = async request => {
    f.network.push(request);
    assert.equal(new URL(request.url).pathname, '/product/search');
    const body = JSON.parse(request.body);
    assert.deepEqual(body.readable_cube_ids, ['alpha', 'beta']);
    assert.equal(body.mode, 'mixture');
    assert.equal(body.internet_search, false);
    assert.equal(body.include_preference && body.search_tool_memory && body.include_skill_memory, true);
    const bucket = (cube_id, id, type) => [{ cube_id, memories: [{ id, memory: id, metadata: { memory_type: type, relativity: 0.7 } }] }];
    return json({ code: 200, data: {
      text_mem: bucket('alpha', 'text', 'LongTermMemory'), pref_mem: bucket('beta', 'pref', 'PreferenceMemory'),
      tool_mem: bucket('alpha', 'tool', 'ToolSchemaMemory'), skill_mem: bucket(misplaced ? 'foreign' : 'beta', 'skill', 'SkillMemory'),
    } });
  };
  const args = { action: 'mixed_search', remoteRevision: enabled.revision, userId: 'owner', cubeId: 'alpha,beta', text: 'sample query', confirmed: true };
  await assert.rejects(f.panel('memos.remote', { ...args, cubeId: 'alpha,alpha' }), /不同的 Cube/);
  assert.equal(f.network.length, 0);
  const result = await f.panel('memos.remote', args);
  assert.deepEqual(Object.keys(result.collections), ['text', 'preference', 'tool', 'skill']);
  assert.deepEqual(result.collections.skill[0], { cubeId: 'beta', id: 'skill', text: 'skill', searchMode: 'mixture', memoryType: 'SkillMemory', relativity: 0.7 });
  assert.equal(result.supplement, undefined);
  assert.equal(f.network.length, 1);
  misplaced = true;
  await assert.rejects(f.panel('memos.remote', args), /返回的 Cube/);
  assert.equal((await f.agent({ action: 'list' })).total, 0);
});

test('mixed search fills empty categories once and retains the primary results on a gateway failure', async t => {
  const f = await fixture(t);
  f.settings.remoteFeaturesEnabled = true;
  const { revision } = await saveRemoteConfig(f.pi, config);
  const args = { action: 'mixed_search', remoteRevision: revision, userId: 'owner', cubeId: 'alpha,beta', text: 'sample query', confirmed: true };
  const bucket = (cube_id, id) => [{ cube_id, memories: [{ id, memory: id }] }];
  let primary;
  let supplementStatus = 200;
  f.pi.net.fetch = async request => {
    f.network.push(request);
    const body = JSON.parse(request.body);
    if (body.mode === 'mixture') {
      primary = request;
      return json({ code: 200, data: { text_mem: bucket('alpha', 'primary-text'), tool_mem: bucket('beta', 'primary-tool'), pref_mem: [], skill_mem: [] } });
    }
    assert.equal(request.url, primary.url);
    assert.deepEqual(request.headers, primary.headers);
    assert.equal(request.redirect, 'error');
    assert.deepEqual(body, { ...JSON.parse(primary.body), mode: 'fast', search_tool_memory: false });
    return json({ code: supplementStatus, data: { text_mem: bucket('alpha', 'fast-text'), tool_mem: [], pref_mem: bucket('alpha', 'pref'), skill_mem: bucket('beta', 'skill') } }, supplementStatus);
  };
  const result = await f.panel('memos.remote', args);
  assert.equal(f.network.length, 2);
  assert.deepEqual(result.supplement, { categories: ['preference', 'skill'] });
  assert.deepEqual(Object.values(result.collections).flat().map(row => [row.id, row.searchMode]),
    [['primary-text', 'mixture'], ['pref', 'fast'], ['primary-tool', 'mixture'], ['skill', 'fast']]);
  supplementStatus = 503;
  const partial = await f.panel('memos.remote', args);
  assert.equal(partial.supplement.httpStatus, 503);
  assert.equal(partial.collections.text[0].id, 'primary-text');
  assert.deepEqual(partial.collections.preference, []);
  assert.equal(f.network.length, 4);
  supplementStatus = 403;
  await assert.rejects(f.panel('memos.remote', args), /HTTP 403/);
  assert.equal(f.network.length, 6);
  assert.equal((await f.agent({ action: 'list' })).total, 0);
});

test('mixed search rejects invalid supplemental records and stops on changed panel or connection state', async t => {
  const f = await fixture(t);
  f.settings.remoteFeaturesEnabled = true;
  const { revision } = await saveRemoteConfig(f.pi, config);
  const args = { action: 'mixed_search', remoteRevision: revision, userId: 'owner', cubeId: 'alpha,beta', text: 'sample query', confirmed: true };
  const empty = { text_mem: [], pref_mem: [], tool_mem: [], skill_mem: [] };
  const item = { id: 'pref', memory: 'preference text' };
  let rows = [{ cube_id: 'foreign', memories: [item] }];
  let afterPrimary;
  f.pi.net.fetch = async request => {
    f.network.push(request);
    if (JSON.parse(request.body).mode === 'mixture') {
      await afterPrimary?.();
      return json({ code: 200, data: empty });
    }
    return json({ code: 200, data: { ...empty, pref_mem: rows } });
  };
  await assert.rejects(f.panel('memos.remote', args), /返回的 Cube/);
  rows = [{ cube_id: 'alpha', memories: [{ ...item, metadata: { user_id: 'different-owner' } }] }];
  await assert.rejects(f.panel('memos.remote', args), /用户或 Cube/);
  rows = [{ cube_id: 'alpha', memories: [item, item] }];
  await assert.rejects(f.panel('memos.remote', args), /条目无效或重复/);
  assert.equal(f.network.length, 6);
  afterPrimary = () => { f.session.sessionId = 'changed'; };
  await assert.rejects(f.panel('memos.remote', args), /会话/);
  assert.equal(f.network.length, 7);
  afterPrimary = () => saveRemoteConfig(f.pi, { ...config, memoryUrl: 'https://other.example.test' });
  await assert.rejects(f.panel('memos.remote', args), { code: 'CONNECTION_CHANGED' });
  assert.equal(f.network.length, 8);
});
