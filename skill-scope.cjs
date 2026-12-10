const { createHash, randomUUID } = require('node:crypto');
const { lstat, mkdir, readFile, rename, rm, writeFile } = require('node:fs/promises');
const { join, resolve } = require('node:path');

const validId = value => typeof value === 'string' && /^[\w:-]{1,180}$/.test(value);
const hash = text => createHash('sha256').update(text).digest('hex');
const pathKey = path => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);

function selectedSkillLibrary(settings) {
  return typeof settings.skillScopeLibrary === 'string' ? settings.skillScopeLibrary.trim() : '';
}

function skillScopeRevision(settings) {
  return hash(JSON.stringify([
    settings.userId?.trim(), settings.projectIsolation !== false, settings.sessionIsolation === true,
    settings.sharedProjectFolders ?? '', settings.projectIsolationFolders ?? '', settings.sessionIsolationFolders ?? '',
    settings.libraryNames ?? '', selectedSkillLibrary(settings), settings.skillLearning === true,
    settings.skillFollowModel === true, settings.skillLightweight === true, settings.skillPort ?? 18806,
  ]));
}

const librarySkillScope = (userId, cubeId) => hash(JSON.stringify([userId, cubeId]));
const scopePath = (directory, sessionId) => join(directory, 'skill-scope-routes', hash(sessionId) + '.json');

async function recordSkillScope(directory, { sessionId, turnId, scope, projectPath, revision }, signal) {
  if (!validId(sessionId) || !validId(turnId) || !/^[a-f0-9]{64}$/.test(scope) || !/^[a-f0-9]{64}$/.test(revision)) throw new Error('Invalid skill scope route');
  signal?.throwIfAborted();
  const record = { sessionId, turnId, scope, projectPath: projectPath ? pathKey(projectPath) : null, revision, observedAt: Date.now() };
  const path = scopePath(directory, sessionId);
  const temporary = path + '.' + randomUUID() + '.tmp';
  const root = join(directory, 'skill-scope-routes');
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory()) throw new Error('Unsafe skill scope route directory');
  try {
    await writeFile(temporary, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
    signal?.throwIfAborted();
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

async function readSkillScope(directory, { sessionId, cwd, revision, after }) {
  if (!validId(sessionId) || !Number.isSafeInteger(after)) return null;
  const root = await lstat(join(directory, 'skill-scope-routes')).catch(() => null);
  if (!root?.isDirectory() || root.isSymbolicLink()) return null;
  const path = scopePath(directory, sessionId);
  const info = await lstat(path).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 4096) return null;
  const record = await readFile(path, 'utf8').then(JSON.parse).catch(() => null);
  if (!record || record.sessionId !== sessionId || !validId(record.turnId) ||
      !/^[a-f0-9]{64}$/.test(record.scope) || record.revision !== revision ||
      !Number.isSafeInteger(record.observedAt) || record.observedAt < after || record.observedAt > Date.now() + 1000 ||
      Date.now() - record.observedAt > 86400000 || (record.projectPath !== null && record.projectPath !== pathKey(cwd))) return null;
  return record;
}

module.exports = { librarySkillScope, readSkillScope, recordSkillScope, selectedSkillLibrary, skillScopeRevision };
