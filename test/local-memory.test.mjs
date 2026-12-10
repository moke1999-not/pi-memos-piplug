import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

if (!process.env.PI_SCRATCH_DIR || resolve(process.env.PI_SCRATCH_DIR).split(/[\\/]/)[0].toLowerCase() === 'c:') {
  throw new Error('Set PI_SCRATCH_DIR to this session\'s D-drive scratch directory before running local storage tests.');
}
for (const name of ['TEMP', 'TMP', 'TMPDIR']) process.env[name] = process.env.PI_SCRATCH_DIR;
const require = createRequire(new URL('../package.json', import.meta.url));
const local = require('./local-memory.cjs');
const entry = new URL('../main.js', import.meta.url);
const source = await readFile(entry, 'utf8');
const base = { scope: 'a'.repeat(64), cubeId: `pi-project-${'b'.repeat(64)}`, library: 'default' };

async function fixture(t, name = 'memos-sqlite-') {
  const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR, name));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
function withDatabase(directory, options, run) {
  return local.withLocalStore(directory, options, run);
}

 test('status is read-only; explicit initialization creates a new SQLite database', async t => {
  const directory = await fixture(t);
  assert.equal(local.storageStatus(directory).status, 'uninitialized');
  assert.deepEqual(await readdir(directory), []);
  const result = local.initialize(directory);
  assert.equal(result.status, 'ready');
  assert.match(result.filename, /memos-local\.sqlite$/);
  const files = await readdir(directory);
  assert.deepEqual(files, ['memos-local.sqlite']);
  assert.equal(local.storageStatus(directory).status, 'ready');
  assert.equal(withDatabase(directory, {}, db => db.prepare('PRAGMA user_version').get().user_version), 1);
});

test('never overwrites an unrelated database or opens an uninitialized path for reads', async t => {
  const directory = await fixture(t);
  assert.throws(() => withDatabase(directory, {}, () => 1), { status: 'uninitialized' });
  await writeFile(join(directory, 'memos-local.sqlite'), 'not a database');
  const before = await readFile(join(directory, 'memos-local.sqlite'));
  assert.throws(() => local.initialize(directory), /不是 SQLite/);
  assert.deepEqual(await readFile(join(directory, 'memos-local.sqlite')), before);
  assert.equal(local.storageStatus(directory).status, 'invalid');
});

test('creates persistent IDs and searches scoped literal text across selected libraries', async t => {
  const directory = await fixture(t);
  local.initialize(directory);
  const named = { ...base, library: '参考资料', cubeId: `pi-named-${'c'.repeat(64)}` };
  const ids = withDatabase(directory, { write: true }, db => [
    local.add(db, base, "PowerShell %_ ' OR 1=1 -- 中文记忆🙂"),
    local.add(db, named, 'PowerShell 参考资料'),
    local.add(db, { ...base, scope: 'd'.repeat(64), cubeId: `pi-project-${'e'.repeat(64)}` }, 'PowerShell 另一用户项目'),
  ]);
  assert.equal(withDatabase(directory, {}, db => local.search(db, base, '中文记忆').memories.length), 1);
  assert.equal(withDatabase(directory, {}, db => local.search(db, base, "%_ ' OR 1=1 --").memories.length), 1);
  assert.equal(withDatabase(directory, {}, db => local.search(db, base, 'PowerShell').memories.length), 1);
  assert.equal(withDatabase(directory, {}, db => local.search(db, base, 'PowerShell', { libraries: [base, named] }).memories.length), 2);
  assert.equal(withDatabase(directory, {}, db => local.search(db, base, 'PowerShell', { kind: 'knowledge' }).memories.length), 0);
  assert.equal(withDatabase(directory, {}, db => local.get(db, base, ids[0]).text), "PowerShell %_ ' OR 1=1 -- 中文记忆🙂");
  assert.throws(() => withDatabase(directory, {}, db => local.get(db, base, ids[2])), /找不到/);
  const reopened = withDatabase(directory, {}, db => local.list(db, base, { limit: 10 }));
  assert.deepEqual(reopened.memories.map(row => row.memoryId), [ids[0]]);
});

test('feedback is append-only; exact delete is transactional and scope-bound', async t => {
  const directory = await fixture(t);
  local.initialize(directory);
  const { old, other, correction } = withDatabase(directory, { write: true }, db => {
    const old = local.add(db, base, '原始事实');
    const correction = local.feedback(db, base, old, '更正后的事实');
    const other = local.add(db, { ...base, cubeId: `pi-shared-${'f'.repeat(64)}` }, '共享事实');
    local.deleteMemory(db, base, old);
    return { old, other, correction };
  });
  withDatabase(directory, {}, db => assert.throws(() => local.get(db, base, old), /找不到/));
  assert.equal(withDatabase(directory, {}, db => local.get(db, base, correction.memoryId).text), '更正后的事实');
  assert.equal(withDatabase(directory, {}, db => local.get(db, { ...base, cubeId: `pi-shared-${'f'.repeat(64)}` }, other).text), '共享事实');
});

test('source import is idempotent, split safely and delete only within its library', async t => {
  const directory = await fixture(t);
  local.initialize(directory);
  const sourceId = `pi-desktop-file-${'1'.repeat(64)}`;
  const content = '第一段🙂\n'.repeat(2200);
  const { first, repeated } = withDatabase(directory, { write: true }, db => ({
    first: local.addSource(db, base, content, sourceId),
    repeated: local.addSource(db, base, content, sourceId),
  }));
  assert.ok(first > 1);
  assert.equal(repeated, 0);
  assert.equal(withDatabase(directory, {}, db => local.list(db, base, { kind: 'knowledge', sourceId, limit: 100 })).total, first);
  assert.equal(withDatabase(directory, {}, db => local.search(db, base, '第一段', { kind: 'knowledge' }).memories.length), 4);
  assert.equal(withDatabase(directory, { write: true }, db => local.deleteSource(db, base, sourceId).deleted), first);
  assert.equal(withDatabase(directory, {}, db => local.list(db, base, { kind: 'knowledge', sourceId }).total), 0);
});

test('directory validation refuses missing, root, traversal, network and reparse paths', async t => {
  const directory = await fixture(t);
  assert.equal(local.storageStatus(join(directory, 'missing')).status, 'directory_missing');
  assert.equal(local.storageStatus(process.platform === 'win32' ? 'D:\\' : '/').status, 'invalid');
  assert.equal(local.storageStatus(process.platform === 'win32' ? '\\\\server\\share\\memory' : '//server/share/memory').status, 'invalid');
  assert.throws(() => local.normalizeDirectory(directory + (process.platform === 'win32' ? '\\..\\escape' : '/../escape')), /路径段/);
  const outside = await fixture(t, 'memos-outside-');
  try {
    await symlink(outside, join(directory, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(local.storageStatus(join(directory, 'linked')).status, 'invalid');
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error;
    t.diagnostic('This host does not permit creating a directory symlink; lexical and database-link checks still ran.');
  }
});

function makeHost(directory, settings = {}) {
  const tools = new Map();
  const stored = { localMemoryPath: directory, userId: 'user-a', projectIsolation: true, sessionIsolation: false, sharedProjectFolders: '', projectIsolationFolders: '', sessionIsolationFolders: '', libraryNames: '研发', skillLearning: false, skillFollowModel: false, skillPort: 18806, managerPort: 18807, ...settings };
  let session = { sessionId: 'session-a', projectId: 42, projectPath: 'D:/diagnostic-project' };
  const counts = { net: 0, model: 0, manager: 0 };
  const services = new Map();
  const fake = { plugin: { getSettings: async () => ({ ...stored }), setSettings: async value => Object.assign(stored, value), getDataPath: async () => directory },
    session: { getActive: async () => session, get: async ({ sessionId }) => session.sessionId === sessionId ? session : { ...session, sessionId } },
    agent: { registerTool: async value => tools.set(value.name, value), unregisterTool: async name => tools.delete(name) },
    net: { fetch: async () => { counts.net++; throw new Error('network is disabled in local memory tests'); } },
    services: { register: async value => services.set(value.id, value), unregister: async id => services.delete(id) },
    commands: { register: async () => {}, unregister: async () => {} }, ui: { openPanel: async () => {} },
    models: { list: async () => [] }, agentComplete: async () => { counts.model++; throw new Error('models are disabled'); } };
  const module = { exports: {} };
  const sandbox = { module, require, pi: fake, Buffer, AbortSignal, process, console, URLSearchParams };
  runInNewContext(source, sandbox, { filename: entry.pathname });
  return { fake, stored, counts, tools, get session() { return session; }, set session(value) { session = value; }, ready: module.exports.onLoad().then(() => module.exports) };
}

test('real Agent entry reads and writes local SQLite without network, model or manager calls', async t => {
  const directory = await fixture(t);
  local.initialize(directory);
  const app = makeHost(directory);
  const plugin = await app.ready;
  t.after(() => plugin.onUnload());
  const call = args => app.tools.get('memory').execute(args, { sessionId: 'session-a' });
  const result = await call({ action: 'remember', text: 'host 本地往返记录' });
  assert.equal(result.stored, 1);
  assert.match(result.memoryId, /^[0-9a-f-]{36}$/);
  assert.equal((await call({ action: 'search', text: '本地往返' })).memories[0].memoryId, result.memoryId);
  assert.equal((await call({ action: 'list' })).total, 1);
  assert.equal((await call({ action: 'get', memoryId: result.memoryId })).memory.text, 'host 本地往返记录');
  assert.equal((await call({ action: 'feedback', memoryId: result.memoryId, text: '修订记录' })).added, 1);
  assert.equal((await call({ action: 'list', library: '研发' })).total, 0);
  assert.equal((await call({ action: 'status' })).storage.status, 'ready');
  assert.deepEqual(app.counts, { net: 0, model: 0, manager: 0 });
});

test('Agent project identity and named-library hashes preserve the existing algorithm', async t => {
  const directory = await fixture(t);
  local.initialize(directory);
  const app = makeHost(directory);
  const plugin = await app.ready;
  t.after(() => plugin.onUnload());
  const call = args => app.tools.get('memory').execute(args, { sessionId: 'session-a' });
  const result = await call({ action: 'remember', library: '研发', text: 'project namespace' });
  const expectedProject = `pi-project-${(await import('node:crypto')).createHash('sha256').update(JSON.stringify(['user-a', 42, 'D:/diagnostic-project'])).digest('hex')}`;
  const expectedNamed = `pi-named-${(await import('node:crypto')).createHash('sha256').update(JSON.stringify([expectedProject, '研发'])).digest('hex')}`;
  assert.equal(result.cubeId, expectedNamed);
  app.session = { ...app.session, sessionId: 'session-b' };
  assert.equal((await app.tools.get('memory').execute({ action: 'list', library: '研发' }, { sessionId: 'session-b' })).total, 1);
  app.session = { ...app.session, sessionId: 'session-a', projectId: 43, projectPath: 'D:/another-project' };
  assert.equal((await call({ action: 'list', library: '研发' })).total, 0);
  assert.notEqual((await call({ action: 'remember', text: 'another project note' })).cubeId, expectedProject);
});

test('panel initialization requires exact session/settings revision and explicit confirmation', async t => {
  const directory = await fixture(t);
  const app = makeHost(directory);
  const plugin = await app.ready;
  t.after(() => plugin.onUnload());
  const bootstrap = await plugin.onPanelInvoke('memos.bootstrap');
  const base = { expectedSessionId: 'session-a', expectedRevision: bootstrap.revision };
  await assert.rejects(plugin.onPanelInvoke('memos.initialize', { ...base }), /确认/);
  assert.equal(local.storageStatus(directory).status, 'uninitialized');
  await assert.rejects(plugin.onPanelInvoke('memos.initialize', { ...base, confirmed: true, directory: 'D:/other' }), /外部路径/);
  assert.equal(local.storageStatus(directory).status, 'uninitialized');
  app.stored.localMemoryPath = join(directory, 'changed');
  await assert.rejects(plugin.onPanelInvoke('memos.initialize', { ...base, confirmed: true }), /设置已改变/);
  assert.equal(local.storageStatus(directory).status, 'uninitialized');
  app.stored.localMemoryPath = directory;
  const current = await plugin.onPanelInvoke('memos.bootstrap');
  const result = await plugin.onPanelInvoke('memos.initialize', { expectedSessionId: 'session-a', expectedRevision: current.revision, confirmed: true });
  assert.equal(result.status, 'ready');
  assert.equal(local.storageStatus(directory).status, 'ready');
});

test('session isolation separates sessions and shares only explicitly selected project folders', async t => {
  const directory = await fixture(t);
  local.initialize(directory);
  const app = makeHost(directory, { sessionIsolation: true });
  const plugin = await app.ready;
  t.after(() => plugin.onUnload());
  const first = app.tools.get('memory');
  const a = await first.execute({ action: 'remember', text: 'session A note' }, { sessionId: 'session-a' });
  const expectedA = `pi-session-${(await import('node:crypto')).createHash('sha256').update(JSON.stringify(['user-a', 'session-a'])).digest('hex')}`;
  assert.equal(a.cubeId, expectedA);
  app.session = { ...app.session, sessionId: 'session-b' };
  const b = await first.execute({ action: 'remember', text: 'session B note' }, { sessionId: 'session-b' });
  assert.notEqual(a.cubeId, b.cubeId);
  assert.equal((await first.execute({ action: 'list' }, { sessionId: 'session-b' })).total, 1);
  app.stored.sharedProjectFolders = 'D:/diagnostic-project';
  app.session = { ...app.session, sessionId: 'session-c', projectId: 42 };
  const c = await first.execute({ action: 'remember', text: 'project shared folder note' }, { sessionId: 'session-c' });
  const sharedPath = process.platform === 'win32' ? resolve('D:/diagnostic-project').toLowerCase() : resolve('D:/diagnostic-project');
  assert.equal(c.cubeId, `pi-project-${(await import('node:crypto')).createHash('sha256').update(JSON.stringify(['user-a', sharedPath])).digest('hex')}`);
  app.session = { ...app.session, sessionId: 'session-d', projectId: 99, projectPath: process.platform === 'win32' ? 'd:/DIAGNOSTIC-PROJECT' : 'D:/diagnostic-project' };
  assert.equal((await first.execute({ action: 'list' }, { sessionId: 'session-d' })).total, 1);
  app.session = { ...app.session, projectPath: 'D:/different-folder' };
  assert.equal((await first.execute({ action: 'list' }, { sessionId: 'session-d' })).total, 0);
});
test('shared-folder settings do not change legacy scope unless session isolation is enabled', async t => {
  const directory = await fixture(t);
  local.initialize(directory);
  const app = makeHost(directory, { sharedProjectFolders: 'D:/diagnostic-project' });
  const plugin = await app.ready;
  t.after(() => plugin.onUnload());
  const memory = app.tools.get('memory');
  const saved = await memory.execute({ action: 'remember', text: 'legacy project scope' }, { sessionId: 'session-a' });
  const expectedProject = `pi-project-${(await import('node:crypto')).createHash('sha256').update(JSON.stringify(['user-a', 42, 'D:/diagnostic-project'])).digest('hex')}`;
  assert.equal(saved.cubeId, expectedProject);
  app.session = { ...app.session, sessionId: 'session-b' };
  assert.equal((await memory.execute({ action: 'list' }, { sessionId: 'session-b' })).total, 1);
});

test('per-project project isolation overrides global session isolation and shares across project IDs', async t => {
  const directory = await fixture(t);
  local.initialize(directory);
  const app = makeHost(directory, { sessionIsolation: true, projectIsolationFolders: 'D:/diagnostic-project' });
  const plugin = await app.ready;
  t.after(() => plugin.onUnload());
  const memory = app.tools.get('memory');
  const saved = await memory.execute({ action: 'remember', text: 'explicit project mode' }, { sessionId: 'session-a' });
  const sharedPath = process.platform === 'win32' ? resolve('D:/diagnostic-project').toLowerCase() : resolve('D:/diagnostic-project');
  assert.equal(saved.cubeId, `pi-project-${(await import('node:crypto')).createHash('sha256').update(JSON.stringify(['user-a', sharedPath])).digest('hex')}`);
  app.session = { ...app.session, sessionId: 'session-b', projectId: 99, projectPath: process.platform === 'win32' ? 'd:/DIAGNOSTIC-PROJECT' : 'D:/diagnostic-project' };
  assert.equal((await memory.execute({ action: 'list' }, { sessionId: 'session-b' })).total, 1);
});

test('per-project session isolation overrides global project isolation', async t => {
  const directory = await fixture(t);
  local.initialize(directory);
  const app = makeHost(directory, { projectIsolation: true, sessionIsolationFolders: 'D:/diagnostic-project' });
  const plugin = await app.ready;
  t.after(() => plugin.onUnload());
  const memory = app.tools.get('memory');
  const a = await memory.execute({ action: 'remember', text: 'explicit session mode' }, { sessionId: 'session-a' });
  assert.match(a.cubeId, /^pi-session-/);
  app.session = { ...app.session, sessionId: 'session-b' };
  assert.equal((await memory.execute({ action: 'list' }, { sessionId: 'session-b' })).total, 0);
test('per-project session isolation overrides a legacy shared-folder exception', async t => {
  const directory = await fixture(t);
  local.initialize(directory);
  const app = makeHost(directory, { sessionIsolation: true, sharedProjectFolders: 'D:/diagnostic-project', sessionIsolationFolders: 'D:/diagnostic-project' });
  const plugin = await app.ready;
  t.after(() => plugin.onUnload());
  const memory = app.tools.get('memory');
  const saved = await memory.execute({ action: 'remember', text: 'new per-project mode wins' }, { sessionId: 'session-a' });
  assert.match(saved.cubeId, /^pi-session-/);
  app.session = { ...app.session, sessionId: 'session-b' };
  assert.equal((await memory.execute({ action: 'list' }, { sessionId: 'session-b' })).total, 0);
});
});
test('session isolation separates sessions even when project isolation is disabled and no project is attached', async t => {
  const directory = await fixture(t);
  local.initialize(directory);
  const app = makeHost(directory, { projectIsolation: false, sessionIsolation: true });
  app.session = { sessionId: 'session-a', projectId: null, projectPath: null };
  const plugin = await app.ready;
  t.after(() => plugin.onUnload());
  const memory = app.tools.get('memory');
  const first = await memory.execute({ action: 'remember', text: 'unbound session note' }, { sessionId: 'session-a' });
  assert.match(first.cubeId, /^pi-session-/);
  app.session = { sessionId: 'session-b', projectId: null, projectPath: null };
  assert.equal((await memory.execute({ action: 'list' }, { sessionId: 'session-b' })).total, 0);
});

test('folder editor switches, reads back and clears a project rule without changing other settings', async t => {
  const directory = await fixture(t);
  local.initialize(directory);
  const path = 'D:/diagnostic-project';
  const other = local.normalizeDirectory('D:/another-project');
  const app = makeHost(directory, { projectIsolationFolders: other });
  const plugin = await app.ready;
  t.after(() => plugin.onUnload());
  const snapshot = () => plugin.onPanelInvoke('memos.bootstrap');
  const invoke = (current, args) => plugin.onPanelInvoke('memos.projectFolder', {
    path, expectedSessionId: app.session.sessionId, expectedRevision: current.revision, ...args,
  });
  const project = await snapshot();
  assert.equal((await invoke(project)).mode, 'default');
  await assert.rejects(invoke(project, { path: 'relative/folder' }), /绝对路径/);
  await assert.rejects(invoke(project, { mode: 'project' }), /确认/);
  const concurrent = await Promise.allSettled([
    invoke(project, { mode: 'project', confirmed: true }),
    invoke(project, { path: 'D:/third-project', mode: 'session', confirmed: true }),
  ]);
  assert.deepEqual(concurrent.map(result => result.status), ['fulfilled', 'rejected']);
  assert.match(concurrent[1].reason.message, /设置已改变/);
  const memory = app.tools.get('memory');
  await memory.execute({ action: 'remember', text: 'shared project note' }, { sessionId: 'session-a' });
  assert.equal((await memory.execute({ action: 'list' }, { sessionId: 'session-b' })).total, 1);
  const beforeSwitch = await snapshot();
  const alternatePath = process.platform === 'win32' ? 'd:/DIAGNOSTIC-PROJECT' : path;
  assert.equal((await invoke(beforeSwitch, { path: alternatePath })).mode, 'project');
  await invoke(beforeSwitch, { path: alternatePath, mode: 'session', confirmed: true });
  const session = await snapshot();
  assert.equal(session.session.memoryMode, 'session');
  assert.equal(session.settings.projectIsolationFolders, other);
  assert.equal(session.settings.sessionIsolationFolders, local.normalizeDirectory(alternatePath));
  await memory.execute({ action: 'remember', text: 'session-only note' }, { sessionId: 'session-a' });
  assert.equal((await memory.execute({ action: 'list' }, { sessionId: 'session-b' })).total, 0);
  await invoke(session, { mode: 'default', confirmed: true });
  const reset = await snapshot();
  assert.equal(reset.settings.sessionIsolationFolders, '');
  assert.equal(reset.settings.projectIsolationFolders, other);
  assert.equal(reset.settings.localMemoryPath, directory);
  assert.equal(reset.settings.userId, 'user-a');
  assert.equal(reset.session.memoryMode, 'project');
  await invoke(reset, { mode: 'project', confirmed: true });
  assert.equal((await memory.execute({ action: 'list' }, { sessionId: 'session-b' })).total, 1);
});

test('panel loads the current project and the catalog using the same folder rules', async t => {
  const directory = await fixture(t);
  const path = 'D:/diagnostic-project';
  const altPath = process.platform === 'win32' ? 'd:/DIAGNOSTIC-PROJECT' : path;
  const other = 'D:/recent-project';
  const old = 'D:/configured-outside-catalog';
  const app = makeHost(directory, { sessionIsolationFolders: altPath, projectIsolationFolders: old });
  app.fake.projects = { list: async () => [
    { name: '另一个项目', primaryPath: other }, { name: '当前项目名', primaryPath: path },
    { name: '重复路径', primaryPath: altPath }, { name: '远程项目', primaryPath: 'remote-project:1' },
  ] };
  const plugin = await app.ready;
  t.after(() => plugin.onUnload());
  const bootstrap = () => plugin.onPanelInvoke('memos.bootstrap');
  const first = await bootstrap();
  assert.equal(first.currentProject.name, '当前项目名');
  assert.equal(first.currentProject.path, local.normalizeDirectory(path));
  assert.equal(first.currentProject.mode, 'session');
  assert.equal(first.projectFolders.length, 3);
  assert.equal(first.projectFolders.find(entry => entry.name === '另一个项目').mode, 'default');
  assert.equal(first.projectFolders.find(entry => entry.path === local.normalizeDirectory(old)).mode, 'project');
  app.session = { ...app.session, sessionId: 'session-b', projectPath: other };
  await assert.rejects(plugin.onPanelInvoke('memos.projectFolder', { path, mode: 'project', confirmed: true,
    expectedSessionId: first.session.sessionId, expectedRevision: first.revision }), /当前会话已改变/);
  assert.equal((await bootstrap()).currentProject.name, '另一个项目');
  app.fake.projects.list = async () => { throw new Error('host catalog unavailable'); };
  assert.equal((await bootstrap()).currentProject.path, local.normalizeDirectory(other));
  app.session = null;
  assert.equal((await bootstrap()).currentProject, null);
});

test('first successful trash transaction preserves version-one records and their IDs', async t => {
  const directory = await fixture(t);
  local.initialize(directory);
  const file = join(directory, 'memos-local.sqlite');
  const read = run => withDatabase(directory, {}, run);
  const write = run => withDatabase(directory, { write: true }, run);
  const id = write(db => local.add(db, base, '可恢复偏好', 'preference'));
  const original = await readFile(file);
  assert.equal(read(db => local.list(db, base, { trash: true, kind: 'preference' })).total, 0);
  assert.deepEqual(await readFile(file), original);
  assert.throws(() => write(db => local.changeTrash(db, base, 'trash', { memoryId: 'missing' })), /找不到/);
  assert.equal(read(db => db.prepare('PRAGMA user_version').get().user_version), 1);
  const created = read(db => db.prepare('SELECT created_at FROM local_memories WHERE id=?').get(id).created_at);
  const other = { ...base, cubeId: 'pi-session-' + 'c'.repeat(64) };
  assert.equal(write(db => local.changeTrash(db, base, 'trash', { memoryId: id, kind: 'preference' })).trashed, 1);
  assert.equal(read(db => db.prepare('PRAGMA user_version').get().user_version), 2);
  assert.equal(read(db => local.search(db, base, '可恢复')).memories.length, 0);
  assert.equal(read(db => local.list(db, other, { trash: true, kind: 'preference' })).total, 0);
  assert.throws(() => write(db => local.changeTrash(db, other, 'restore', { memoryId: id })), /找不到/);
  const [entry] = read(db => local.list(db, base, { trash: true, kind: 'preference' })).memories;
  assert.equal(entry.memoryId, id);
  assert.ok(Number.isSafeInteger(entry.deletedAt));
  assert.equal(write(db => local.changeTrash(db, base, 'restore', { memoryId: id })).restored, 1);
  assert.equal(read(db => local.get(db, base, id)).text, '可恢复偏好');
  assert.equal(read(db => db.prepare('SELECT created_at FROM local_memories WHERE id=?').get(id).created_at), created);
  write(db => local.changeTrash(db, base, 'trash', { memoryId: id }));
  assert.equal(write(db => local.changeTrash(db, base, 'purge', { memoryId: id })).deleted, 1);
  assert.throws(() => write(db => local.changeTrash(db, base, 'restore', { memoryId: id })), /找不到/);
  assert.equal(read(db => db.prepare('PRAGMA quick_check').get().quick_check), 'ok');
});

test('imported fragments are moved and restored together within the original library', async t => {
  const directory = await fixture(t);
  local.initialize(directory);
  const read = run => withDatabase(directory, {}, run);
  const write = run => withDatabase(directory, { write: true }, run);
  const sourceId = 'pi-desktop-file-' + '8'.repeat(64);
  const text = '回收站测试资料。'.repeat(1000);
  const named = { ...base, library: '资料', cubeId: 'pi-named-' + 'd'.repeat(64) };
  const list = (scope, trash) => read(db => local.list(db, scope, { kind: 'knowledge', sourceId, trash, limit: 100 }));
  const count = write(db => local.addSource(db, base, text, sourceId));
  write(db => local.addSource(db, named, text, sourceId));
  const ids = list(base, false).memories.map(row => row.memoryId);
  assert.ok(count > 1);
  assert.throws(() => write(db => local.changeTrash(db, base, 'trash', { memoryId: ids[0] })), /找不到/);
  assert.equal(write(db => local.changeTrash(db, base, 'trash', { sourceId })).trashed, count);
  assert.equal(list(base, false).total, 0);
  assert.equal(list(named, false).total, count);
  assert.equal(list(named, true).total, 0);
  assert.equal(list(base, true).total, count);
  assert.throws(() => write(db => local.addSource(db, base, text, sourceId)), /回收站/);
  assert.equal(write(db => local.changeTrash(db, base, 'restore', { sourceId })).restored, count);
  assert.deepEqual(list(base, false).memories.map(row => row.memoryId), ids);
  write(db => local.changeTrash(db, base, 'trash', { sourceId }));
  assert.equal(write(db => local.changeTrash(db, base, 'purge', { sourceId })).deleted, count);
  assert.equal(write(db => local.addSource(db, base, text, sourceId)), count);
});

test('panel requires confirmation for trash changes and lists recoverable records separately', async t => {
  const directory = await fixture(t);
  local.initialize(directory);
  const app = makeHost(directory, { sessionIsolation: true });
  const plugin = await app.ready;
  t.after(() => plugin.onUnload());
  const { memoryId } = await app.tools.get('memory').execute({ action: 'remember', text: '回收站面板记录' }, { sessionId: 'session-a' });
  const { revision } = await plugin.onPanelInvoke('memos.bootstrap');
  const invoke = (channel, payload) => plugin.onPanelInvoke(channel, { expectedSessionId: app.session.sessionId, expectedRevision: revision, ...payload });
  const edit = (action, confirmed) => invoke('memos.maintenance', { action, memoryId, confirmed });
  await assert.rejects(edit('trash', false), /确认/);
  assert.equal((await edit('trash', true)).trashed, 1);
  assert.equal((await invoke('memos.memory', { action: 'list' })).total, 0);
  assert.equal((await invoke('memos.memory', { action: 'list_trash' })).memories[0].memoryId, memoryId);
  app.session = { ...app.session, sessionId: 'session-b' };
  await assert.rejects(edit('restore', true), /找不到/);
  assert.equal((await invoke('memos.memory', { action: 'list_trash' })).total, 0);
  app.session = { ...app.session, sessionId: 'session-a' };
  assert.equal((await edit('restore', true)).restored, 1);
  assert.equal((await invoke('memos.memory', { action: 'list' })).memories[0].memoryId, memoryId);
  assert.deepEqual(app.counts, { net: 0, model: 0, manager: 0 });
});

test('panel memory writes reject a settings change after the initial check', async t => {
  const directory = await fixture(t);
  const other = await fixture(t);
  local.initialize(directory);
  local.initialize(other);
  const app = makeHost(directory);
  const plugin = await app.ready;
  t.after(() => plugin.onUnload());
  const { revision } = await plugin.onPanelInvoke('memos.bootstrap');
  app.fake.session.getActive = async () => {
    app.stored.localMemoryPath = other;
    app.stored.sessionIsolationFolders = app.session.projectPath;
    return app.session;
  };
  await assert.rejects(plugin.onPanelInvoke('memos.memory', { action: 'remember', text: 'stale panel write',
    expectedSessionId: app.session.sessionId, expectedRevision: revision, confirmed: true }), /设置已改变/);
  for (const path of [directory, other]) {
    assert.equal(withDatabase(path, {}, db => db.prepare('SELECT count(*) AS total FROM local_memories').get().total), 0);
  }
});

test('panel maintenance rejects a session change while resolving the confirmed scope', async t => {
  const directory = await fixture(t);
  local.initialize(directory);
  const app = makeHost(directory, { sessionIsolation: true });
  const plugin = await app.ready;
  t.after(() => plugin.onUnload());
  const call = args => app.tools.get('memory').execute(args, { sessionId: 'session-a' });
  const { memoryId } = await call({ action: 'remember', text: 'keep active record' });
  const { revision } = await plugin.onPanelInvoke('memos.bootstrap');
  const initial = app.session;
  app.fake.session.get = async () => {
    app.session = { ...initial, sessionId: 'session-b' };
    return initial;
  };
  await assert.rejects(plugin.onPanelInvoke('memos.maintenance', { action: 'trash', memoryId,
    expectedSessionId: initial.sessionId, expectedRevision: revision, confirmed: true }), /当前会话已改变/);
  assert.equal((await call({ action: 'list' })).total, 1);
  assert.equal((await call({ action: 'list_trash' })).total, 0);
});

test('panel memory rejects a project change on the same session after refresh', async t => {
  const directory = await fixture(t);
  local.initialize(directory);
  const app = makeHost(directory);
  const plugin = await app.ready;
  t.after(() => plugin.onUnload());
  const { revision } = await plugin.onPanelInvoke('memos.bootstrap');
  app.session = { ...app.session, projectId: 43, projectPath: 'D:/another-project' };
  await assert.rejects(plugin.onPanelInvoke('memos.memory', { action: 'remember', text: 'stale project write',
    expectedSessionId: app.session.sessionId, expectedRevision: revision, confirmed: true }), /刷新面板/);
  assert.equal(withDatabase(directory, {}, db => db.prepare('SELECT count(*) AS total FROM local_memories').get().total), 0);
});

test('panel memory rejects a new project ID on the same session and path', async t => {
  const directory = await fixture(t);
  local.initialize(directory);
  const app = makeHost(directory);
  app.fake.session.getActive = async () => ({ sessionId: app.session.sessionId, projectPath: app.session.projectPath });
  const plugin = await app.ready;
  t.after(() => plugin.onUnload());
  const { revision } = await plugin.onPanelInvoke('memos.bootstrap');
  app.session = { ...app.session, projectId: 43 };
  await assert.rejects(plugin.onPanelInvoke('memos.memory', { action: 'remember', text: 'stale project ID',
    expectedSessionId: app.session.sessionId, expectedRevision: revision, confirmed: true }), /刷新面板/);
  assert.equal(withDatabase(directory, {}, db => db.prepare('SELECT count(*) AS total FROM local_memories').get().total), 0);
});

test('confirmed panel imports use the current project and selected library, with content deduplication', async t => {
  const directory = await fixture(t);
  const project = await fixture(t, 'memos-import-project-');
  const text = '本地导入回归正文';
  await writeFile(join(project, 'notes.txt'), text);
  local.initialize(directory);
  const app = makeHost(directory, { sessionIsolation: true });
  app.session = { ...app.session, projectPath: project };
  app.fake.workspace = { get: async () => ({ path: project }) };
  let reads = 0;
  app.fake.fs = { readRange: async (path, offset, length) => {
    assert.equal(path, 'notes.txt');
    assert.equal(offset, 0);
    reads++;
    const bytes = await readFile(join(project, path));
    return { bytes: bytes.subarray(offset, offset + length), totalSize: bytes.length };
  } };
  const plugin = await app.ready;
  t.after(() => plugin.onUnload());
  const { revision } = await plugin.onPanelInvoke('memos.bootstrap');
  const invoke = payload => plugin.onPanelInvoke('memos.memory', {
    expectedSessionId: app.session.sessionId, expectedRevision: revision, library: '研发', ...payload,
  });
  const request = { action: 'import_file', path: 'notes.txt' };
  await assert.rejects(invoke(request), /确认/);
  await assert.rejects(invoke({ ...request, path: '../notes.txt', confirmed: true }), /相对文件路径/);
  assert.equal(reads, 0);
  const imported = await invoke({ ...request, confirmed: true });
  assert.equal(imported.stored, 1);
  assert.equal((await invoke({ ...request, confirmed: true })).stored, 0);
  assert.equal((await invoke({ action: 'list', kind: 'knowledge', sourceId: imported.sourceId })).memories[0].text, text);
  assert.equal((await invoke({ action: 'list', kind: 'knowledge', library: 'default' })).total, 0);
  assert.equal((await app.tools.get('memory').execute({ action: 'list', kind: 'knowledge', library: '研发' }, { sessionId: 'session-b' })).total, 0);
  assert.deepEqual(app.counts, { net: 0, model: 0, manager: 0 });
});

test('panel document import rechecks isolation before writing parsed text', async t => {
  const directory = await fixture(t);
  local.initialize(directory);
  t.mock.method(require('./knowledge.cjs'), 'loadKnowledgeFile', async () => {
    app.stored.sessionIsolationFolders = app.session.projectPath;
    return { content: 'stale document text', sourceId: `pi-desktop-file-${'1'.repeat(64)}`, kind: 'document' };
  });
  const app = makeHost(directory);
  const plugin = await app.ready;
  t.after(() => plugin.onUnload());
  const { revision } = await plugin.onPanelInvoke('memos.bootstrap');
  await assert.rejects(plugin.onPanelInvoke('memos.memory', { action: 'import_file', path: 'notes.txt',
    expectedSessionId: app.session.sessionId, expectedRevision: revision, confirmed: true }), /设置已改变/);
  assert.equal(withDatabase(directory, {}, db => db.prepare('SELECT count(*) AS total FROM local_memories').get().total), 0);
});

test('corrections supersede history in literal/fulltext/default lists, including chains and trash restoration', async t => {
  const directory = await fixture(t);
  local.initialize(directory);
  const read = run => withDatabase(directory, {}, run);
  const write = run => withDatabase(directory, { write: true }, run);
  const original = write(db => local.add(db, base, 'obsolete decision'));
  const fixed = write(db => local.feedback(db, base, original, 'current decision'));
  assert.deepEqual(fixed, { memoryId: fixed.memoryId, added: 1, updated: 0, supersedes: original });
  assert.equal(read(db => local.get(db, base, original)).supersededBy, fixed.memoryId);
  assert.equal(read(db => local.get(db, base, fixed.memoryId)).supersedes, original);
  assert.equal(read(db => local.list(db, base)).total, 1);
  assert.equal(read(db => local.list(db, base, { includeSuperseded: true })).total, 2);
  assert.deepEqual(read(db => local.search(db, base, 'obsolete')).memories, []);
  assert.deepEqual(read(db => local.fullTextSearch(db, base, 'obsolete')).memories, []);
  const before = await readFile(join(directory, 'memos-local.sqlite'));
  assert.throws(() => write(db => local.feedback(db, base, original, 'stale edit')), /已被纠正/);
  assert.deepEqual(await readFile(join(directory, 'memos-local.sqlite')), before);
  const latest = write(db => local.feedback(db, base, fixed.memoryId, 'newest decision')).memoryId;
  assert.equal(read(db => local.get(db, base, fixed.memoryId)).supersededBy, latest);
  write(db => local.changeTrash(db, base, 'trash', { memoryId: original }));
  write(db => local.changeTrash(db, base, 'restore', { memoryId: original }));
  assert.deepEqual(read(db => local.search(db, base, 'obsolete')).memories, []);
  write(db => local.changeTrash(db, base, 'trash', { memoryId: latest }));
  assert.equal(read(db => local.list(db, base)).total, 0);
  write(db => local.changeTrash(db, base, 'restore', { memoryId: latest }));
  assert.equal(read(db => local.list(db, base)).total, 1);
  write(db => local.deleteMemory(db, base, latest));
  assert.equal(read(db => local.list(db, base)).total, 0);
  assert.deepEqual(read(db => local.fullTextSearch(db, base, 'decision')).memories, []);
});

test('readonly v1-v3 search/status never migrate; explicit prepare migrates each verified schema atomically', async t => {
  for (const version of [1, 2, 3]) {
    const directory = await fixture(t);
    local.initialize(directory);
    const write = run => withDatabase(directory, { write: true }, run);
    const read = run => withDatabase(directory, {}, run);
    const id = write(db => local.add(db, base, '中文搜索 storage index'));
    if (version === 2) write(db => {
      local.changeTrash(db, base, 'trash', { memoryId: id });
      local.changeTrash(db, base, 'restore', { memoryId: id });
    });
    if (version === 3) write(db => local.add(db, base, 'classified tool', 'tool'));
    const bytes = await readFile(join(directory, 'memos-local.sqlite'));
    assert.equal(local.storageStatus(directory).status, 'ready');
    assert.equal(read(db => local.indexStatus(db, base)).version, version);
    assert.equal(read(db => local.fullTextSearch(db, base, '中文搜索')).memories[0].memoryId, id);
    assert.equal(read(db => local.fullTextSearch(db, base, 'index storage')).memories[0].memoryId, id);
    assert.deepEqual(await readFile(join(directory, 'memos-local.sqlite')), bytes);
    if (version === 1) {
      assert.throws(() => write(db => local.feedback(db, base, id, '\0invalid')), /文本/);
      assert.deepEqual(await readFile(join(directory, 'memos-local.sqlite')), bytes);
    }
    write(db => local.prepareSearchIndex(db));
    const status = read(db => local.indexStatus(db, base));
    assert.equal(status.version, 4);
    assert.equal(status.ready, true);
    assert.equal(status.active, status.indexed);
    assert.equal(local.storageStatus(directory).status, 'ready');
    assert.equal(read(db => local.fullTextSearch(db, base, 'storage')).memories[0].memoryId, id);
    write(db => local.changeTrash(db, base, 'trash', { memoryId: id }));
    assert.deepEqual(read(db => local.fullTextSearch(db, base, 'storage')).memories, []);
    write(db => local.changeTrash(db, base, 'restore', { memoryId: id }));
    assert.equal(read(db => local.fullTextSearch(db, base, 'storage')).memories[0].memoryId, id);
    assert.equal(read(db => db.prepare('PRAGMA quick_check').get().quick_check), 'ok');
  }
});

test('schema v4 verification refuses unknown objects before any migration or write', async t => {
  const directory = await fixture(t);
  const { filename } = local.initialize(directory);
  withDatabase(directory, { write: true }, db => local.prepareSearchIndex(db));
  const { DatabaseSync } = require('node:sqlite');
  const altered = new DatabaseSync(filename);
  altered.exec('CREATE TABLE unknown_data(value TEXT)');
  altered.close();
  const before = await readFile(filename);
  assert.equal(local.storageStatus(directory).status, 'invalid');
  assert.throws(() => withDatabase(directory, { write: true }, db => local.add(db, base, 'must not write')), { status: 'invalid' });
  assert.deepEqual(await readFile(filename), before);
});
