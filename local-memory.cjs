const path = require('node:path');
const { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync, unlinkSync } = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const { decodeBackup } = require('./backup.cjs');
const sqliteHeader = Buffer.from('SQLite format 3\0');
const filename = 'memos-local.sqlite';

function hasSqliteHeader(filename) {
  let fd;
  try {
    fd = openSync(filename, 'r');
    const stat = fstatSync(fd);
    const header = Buffer.alloc(sqliteHeader.length);
    return stat.isFile() && stat.nlink === 1 && readSync(fd, header, 0, header.length, 0) === header.length && header.equals(sqliteHeader);
  } finally { if (fd !== undefined) closeSync(fd); }
}
const applicationId = 0x50494d4f;
const maxText = 4000;
const maxTransferBytes = 10 * 1024 * 1024;
const maxTransferRecords = 10000;
const snapshotFormat = 'pi-desktop-memos-local-snapshot';
const ordinaryKinds = ['text', 'preference', 'tool', 'skill'];
const classifiedKinds = ['tool', 'skill'];
const memoryIdPattern = /^[A-Za-z0-9_-]{1,180}$/;
const cubePattern = /^pi-(?:project|shared|named|session)-[a-f0-9]{64}$/;
const libraryPattern = /^[A-Za-z0-9\u3400-\u9fff][A-Za-z0-9_\u3400-\u9fff-]{0,39}$/;
const sourcePattern = /^pi-desktop-file-[a-f0-9]{64}$/;
const table = `CREATE TABLE local_memories (
        id TEXT PRIMARY KEY NOT NULL, scope TEXT NOT NULL, cube_id TEXT NOT NULL,
        library TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('text','preference')),
        content TEXT NOT NULL, source_id TEXT, created_at INTEGER NOT NULL,
        CHECK(length(content) BETWEEN 1 AND ${maxText}), CHECK(source_id IS NULL OR kind='text')
      ) STRICT`;
const schema = [table,
  'CREATE INDEX local_memories_scope ON local_memories(scope,cube_id,library,kind,created_at DESC)',
  'CREATE INDEX local_memories_source ON local_memories(scope,cube_id,library,source_id)'];
const trashSchema = [table.replace('CREATE TABLE local_memories', 'CREATE TABLE local_memory_trash')
  .replace('created_at INTEGER NOT NULL,', 'created_at INTEGER NOT NULL, deleted_at INTEGER NOT NULL,'),
  'CREATE INDEX local_memory_trash_scope ON local_memory_trash(scope,cube_id,library,kind,deleted_at DESC)',
  'CREATE INDEX local_memory_trash_source ON local_memory_trash(scope,cube_id,library,source_id)'];
const classifiedSchema = [schema, trashSchema].map(definition => [
  definition[0].replace("'text','preference'", "'text','preference','tool','skill'"), ...definition.slice(1),
]);
const knownSchemas = [null, schema, [...schema, ...trashSchema], classifiedSchema.flat()];
// Version 4 adds derived search data and durable correction tombstones. No triggers:
// trusted_schema stays OFF, and all index updates share the storage transaction.
const searchSchema = [
  `CREATE TABLE local_memory_supersessions (
    scope TEXT NOT NULL, cube_id TEXT NOT NULL, library TEXT NOT NULL,
    memory_id TEXT NOT NULL, superseded_by TEXT NOT NULL,
    PRIMARY KEY(scope,cube_id,library,memory_id), CHECK(memory_id <> superseded_by)
  ) STRICT`,
  `CREATE TABLE local_embedding_models (
    embedding_key TEXT PRIMARY KEY NOT NULL, dimension INTEGER NOT NULL CHECK(dimension BETWEEN 1 AND 4096)
  ) STRICT`,
  `CREATE TABLE local_memory_vectors (
    embedding_key TEXT NOT NULL, scope TEXT NOT NULL, cube_id TEXT NOT NULL, library TEXT NOT NULL,
    memory_id TEXT NOT NULL, text_hash TEXT NOT NULL, dimension INTEGER NOT NULL, vector TEXT NOT NULL,
    PRIMARY KEY(embedding_key,scope,cube_id,library,memory_id,text_hash),
    FOREIGN KEY(embedding_key) REFERENCES local_embedding_models(embedding_key),
    CHECK(dimension BETWEEN 1 AND 4096)
  ) STRICT`,
  `CREATE TABLE local_query_vectors (
    embedding_key TEXT NOT NULL, scope TEXT NOT NULL, cube_id TEXT NOT NULL, library TEXT NOT NULL,
    query_hash TEXT NOT NULL, dimension INTEGER NOT NULL, vector TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY(embedding_key,scope,cube_id,library,query_hash),
    FOREIGN KEY(embedding_key) REFERENCES local_embedding_models(embedding_key),
    CHECK(dimension BETWEEN 1 AND 4096)
  ) STRICT`,
  'CREATE VIRTUAL TABLE local_memory_fts USING fts5(tokens, text_hash UNINDEXED)',
];
const readOnlyHandles = new WeakMap();
let version4Schema;
function expectedSchema(version) {
  if (version !== 4) return knownSchemas[version];
  if (!version4Schema) {
    // FTS5 owns shadow tables. Derive their exact SQL with this SQLite build, never
    // by accepting arbitrary objects found in the database being verified.
    const db = new (databaseClass())(':memory:');
    try {
      db.exec([...knownSchemas[3], ...searchSchema].join(';'));
      version4Schema = db.prepare('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL').all().map(row => row.sql);
    } finally { db.close(); }
  }
  return version4Schema;
}
function textHash(text) { return createHash('sha256').update(text).digest('hex'); }
function activeFilter(db, alias = 'local_memories') {
  return schemaVersion(db) < 4 ? '1' : `NOT EXISTS (SELECT 1 FROM local_memory_supersessions s
    WHERE s.scope=${alias}.scope AND s.cube_id=${alias}.cube_id AND s.library=${alias}.library AND s.memory_id=${alias}.id)`;
}
function searchTokens(text) {
  const normalized = text.normalize('NFKC').toLowerCase();
  const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
  const tokens = [];
  let run = [];
  const flush = () => {
    for (let i = 0; i < run.length; i++) {
      tokens.push('cjk' + run[i].codePointAt(0).toString(16));
      if (i + 1 < run.length) tokens.push('cjk' + run[i].codePointAt(0).toString(16) + 'x' + run[i + 1].codePointAt(0).toString(16));
    }
    run = [];
  };
  let latin = '';
  for (const char of normalized) {
    if (cjk.test(char)) { if (latin) tokens.push(latin); latin = ''; run.push(char); }
    else {
      flush();
      if (/[\p{L}\p{N}_]/u.test(char)) latin += char;
      else if (latin) { tokens.push(latin); latin = ''; }
    }
  }
  flush();
  if (latin) tokens.push(latin);
  return tokens;
}
function syncSearchIndex(db) {
  if (schemaVersion(db) < 4) return;
  const rows = db.prepare(`SELECT rowid,id,scope,cube_id,library,content FROM local_memories WHERE ${activeFilter(db)}`).all();
  const indexed = new Map(db.prepare('SELECT rowid,text_hash FROM local_memory_fts').all().map(row => [row.rowid, row.text_hash]));
  const live = new Map();
  const remove = db.prepare('DELETE FROM local_memory_fts WHERE rowid=?');
  const write = db.prepare('INSERT INTO local_memory_fts(rowid,tokens,text_hash) VALUES(?,?,?)');
  for (const row of rows) {
    const hash = textHash(row.content);
    live.set(JSON.stringify([row.scope, row.cube_id, row.library, row.id]), hash);
    if (indexed.get(row.rowid) !== hash) {
      remove.run(row.rowid);
      write.run(row.rowid, searchTokens(row.content).join(' '), hash);
    }
    indexed.delete(row.rowid);
  }
  for (const rowid of indexed.keys()) remove.run(rowid);
  const discard = db.prepare(`DELETE FROM local_memory_vectors WHERE embedding_key=? AND scope=? AND cube_id=? AND library=? AND memory_id=? AND text_hash=?`);
  for (const row of db.prepare('SELECT embedding_key,scope,cube_id,library,memory_id,text_hash FROM local_memory_vectors').all()) {
    if (live.get(JSON.stringify([row.scope, row.cube_id, row.library, row.memory_id])) !== row.text_hash) {
      discard.run(row.embedding_key, row.scope, row.cube_id, row.library, row.memory_id, row.text_hash);
    }
  }
}
function migrateSearch(db) {
  const version = schemaVersion(db);
  if (version >= 4) return;
  migrateClassified(db, version);
  db.exec(searchSchema.join(';') + '; PRAGMA user_version = 4');
  syncSearchIndex(db);
}
function prepareSearchIndex(db) {
  assertSchema(db);
  return transaction(db, () => { migrateSearch(db); return { version: 4, ready: true }; });
}
function indexStatus(db, scope) {
  const args = validateScope(scope);
  const version = schemaVersion(db);
  const active = db.prepare(`SELECT COUNT(*) AS total FROM local_memories WHERE ${scopeFilter} AND ${activeFilter(db)}`).get(...args).total;
  return { version, ready: version >= 4, active, indexed: version < 4 ? 0 : db.prepare(`SELECT COUNT(*) AS total
    FROM local_memory_fts JOIN local_memories m ON m.rowid=local_memory_fts.rowid
    WHERE m.scope=? AND m.cube_id=? AND m.library=? AND ${activeFilter(db, 'm')}`).get(...args).total,
    vectors: version < 4 ? 0 : db.prepare(`SELECT COUNT(*) AS total FROM local_memory_vectors WHERE ${scopeFilter}`).get(...args).total };
}
const scopeFilter = 'scope=? AND cube_id=? AND library=?';
const memoryColumns = 'id,scope,cube_id,library,kind,content,source_id,created_at';

class StorageError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function databaseClass() {
  try { return require('node:sqlite').DatabaseSync; }
  catch { throw new StorageError('sqlite_unavailable', '此 PI-Desktop 版本不支持内置 SQLite，请升级桌面程序。'); }
}
function normalizeDirectory(value) {
  const windows = process.platform === 'win32';
  const route = windows && typeof value === 'string' ? value.replaceAll('/', '\\') : value;
  if (typeof route !== 'string' || route.length > 1024 || /[\u0000-\u001f]/.test(route) ||
      (windows ? !/^[a-z]:\\[^\\]/i.test(route) : !/^\/[^/]/.test(route))) {
    throw new StorageError('invalid', '请选择本机现有目录的绝对路径（不能是盘符根目录、网络路径或设备路径）。');
  }
  const segments = route.slice(path.parse(route).root.length).split(path.sep);
  if (segments.some((part) => part === '.' || part === '..' || (windows && part &&
      (/[<>:"|?*]|[. ]$/.test(part) || /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)(?:\.|$)/i.test(part))))) {
    throw new StorageError('invalid', '本地记忆目录含无效或不安全的路径段。');
  }
  const normalized = path.resolve(route);
  if (normalized === path.parse(normalized).root) throw new StorageError('invalid', '不能使用盘符根目录。');
  return normalized;
}
function statIfPresent(candidate) {
  try { return lstatSync(candidate); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}
function assertCanonical(candidate, stat, directory) {
  const resolved = realpathSync.native(candidate);
  const comparable = (value) => process.platform === 'win32' ? value.toLowerCase() : value;
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
      comparable(resolved) !== comparable(candidate)) {
    throw new StorageError('invalid', '拒绝使用含链接、重解析路径或异常文件的记忆数据库。');
  }
}
function inspectPath(value) {
  const directory = normalizeDirectory(value);
  const root = path.parse(directory).root;
  let cursor = root;
  for (const component of directory.slice(root.length).split(path.sep)) {
    cursor = path.join(cursor, component);
    const stat = statIfPresent(cursor);
    if (!stat) throw new StorageError('directory_missing', '记忆库目录不存在，请先创建目录或选择现有目录。');
    assertCanonical(cursor, stat, true);
  }
  const database = path.join(directory, filename);
  const exists = statIfPresent(database);
  if (exists) {
    assertCanonical(database, exists, false);
    if (!hasSqliteHeader(database)) throw new StorageError('invalid', '同名文件不是 SQLite 数据库；未修改原文件。');
  }
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const sidecar = database + suffix;
    const stat = statIfPresent(sidecar);
    if (!stat) continue;
    assertCanonical(sidecar, stat, false);
    if (suffix !== '-journal' || !exists) throw new StorageError('invalid', '发现不属于此本地数据库模式的旁文件；未修改任何文件。');
  }
  return { directory, filename: database, exists: Boolean(exists) };
}
function openDatabase(database, readOnly) {
  const DatabaseSync = databaseClass();
  const db = new DatabaseSync(database, { readOnly, enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: false });
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA temp_store = MEMORY; PRAGMA busy_timeout = 1500');
    readOnlyHandles.set(db, readOnly);
    return db;
  } catch (error) { db.close(); throw error; }
}
function schemaVersion(db) { return db.prepare('PRAGMA user_version').get().user_version; }
function assertSchema(db) {
  const version = schemaVersion(db);
  const expected = expectedSchema(version);
  if (!expected || db.prepare('PRAGMA application_id').get().application_id !== applicationId ||
      db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete' ||
      JSON.stringify(db.prepare('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name').all().map(row => row.sql).sort()) !==
        JSON.stringify([...expected].sort())) {
    throw new StorageError('invalid', '同名数据库不是受支持的 MemOS 本地数据库；未修改原文件。');
  }
}
function withLocalStore(directory, { write = false, initialize = false, beforeWrite } = {}, run) {
  const target = inspectPath(directory);
  if (!target.exists && !initialize) throw new StorageError('uninitialized', '请先在 MemOS 管理面板确认并初始化本地记忆库。');
  if (initialize && !target.exists) {
    databaseClass();
    let fd; let identity; let db;
    try {
      fd = openSync(target.filename, 'wx', 0o600);
      identity = fstatSync(fd);
      closeSync(fd); fd = undefined;
      db = openDatabase(target.filename, false);
      db.exec(`PRAGMA synchronous = FULL; BEGIN IMMEDIATE; ${schema.join(';')}; PRAGMA application_id = ${applicationId}; PRAGMA user_version = 1; COMMIT;`);
    } catch (error) {
      if (fd !== undefined) closeSync(fd);
      if (db?.isOpen) db.close();
      try {
        const current = lstatSync(target.filename);
        if (!current.isSymbolicLink() && current.dev === identity?.dev && current.ino === identity?.ino) unlinkSync(target.filename);
      } catch { /* Preserve the original initialization error. */ }
      throw error;
    } finally { if (db?.isOpen) db.close(); }
  }
  const probe = openDatabase(target.filename, true);
  try {
    assertSchema(probe);
    if (!write) return run(probe, target);
  } finally { probe.close(); }
  beforeWrite?.();
  const db = openDatabase(target.filename, false);
  try {
    assertSchema(db);
    db.exec('PRAGMA synchronous = FULL');
    return run(db, target);
  } finally { db.close(); }
}
function storageStatus(directory) {
  try {
    return withLocalStore(directory, {}, (_db, target) => ({ status: 'ready', directory: target.directory, filename: target.filename }));
  } catch (error) {
    return { status: error.status ?? 'invalid', directory, message: error instanceof StorageError ? error.message : '无法只读验证数据库，请检查权限、占用或文件完整性。' };
  }
}
function initialize(directory, beforeWrite) {
  return withLocalStore(directory, { initialize: true, beforeWrite }, (_db, target) => ({ status: 'ready', directory: target.directory, filename: target.filename }));
}
function validateScope(input) {
  if (!input || typeof input.scope !== 'string' || !/^[a-f0-9]{64}$/.test(input.scope) ||
      typeof input.cubeId !== 'string' || !cubePattern.test(input.cubeId) ||
      typeof input.library !== 'string' || !libraryPattern.test(input.library)) throw new Error('记忆范围或库名无效。');
  return [input.scope, input.cubeId, input.library];
}
function validateText(value, limit = maxText, allowBlank = false) {
  if (typeof value !== 'string' || !value || value.length > limit || value.includes('\0') || !value.isWellFormed() ||
      (!allowBlank && !value.trim())) {
    throw new Error(`请输入 1 至 ${limit} 字符的有效文本。`);
  }
  return value;
}
function transaction(db, run, readOnly = false) {
  db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try { const result = run(); if (!readOnly) syncSearchIndex(db); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
function migrateClassified(db, version) {
  if (version >= 3) return;
  for (const [index, tableName] of ['local_memories', 'local_memory_trash'].entries()) {
    const definition = classifiedSchema[index].join(';');
    if (index === 1 && version === 1) {
      db.exec(definition);
      continue;
    }
    const columns = 'rowid,' + memoryColumns + (index === 1 ? ',deleted_at' : '');
    const oldTable = tableName + '_previous';
    db.exec(`ALTER TABLE ${tableName} RENAME TO ${oldTable};
      DROP INDEX ${tableName}_scope; DROP INDEX ${tableName}_source;
      ${definition};
      INSERT INTO ${tableName}(${columns}) SELECT ${columns} FROM ${oldTable};
      DROP TABLE ${oldTable}`);
  }
  db.exec('PRAGMA user_version = 3');
}
function prepareInsert(db, trash = false) {
  const tableName = trash ? 'local_memory_trash' : 'local_memories';
  return db.prepare(`INSERT INTO ${tableName}(${memoryColumns}${trash ? ',deleted_at' : ''}) VALUES(?,?,?,?,?,?,?,?${trash ? ',?' : ''})`);
}
function insert(db, scope, content, kind, sourceId = null) {
  const id = randomUUID();
  prepareInsert(db).run(id, ...validateScope(scope), kind, content, sourceId, Date.now());
  return id;
}
function add(db, scope, text, kind = 'text') {
  if (!ordinaryKinds.includes(kind)) throw new Error('记忆分类无效。');
  validateText(text);
  return transaction(db, () => {
    if (classifiedKinds.includes(kind)) migrateClassified(db, schemaVersion(db));
    return insert(db, scope, text, kind);
  });
}
function hasKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
function addBatch(db, scope, items) {
  const target = validateScope(scope);
  if (!Array.isArray(items) || items.length > maxTransferRecords) throw new Error('批量记忆不能超过 10000 条。');
  const rows = [];
  let bytes = 0;
  let classified = false;
  for (const item of items) {
    if (!hasKeys(item, ['kind', 'text'])) throw new Error('批量记忆格式无效。');
    const { kind, text } = item;
    if (!ordinaryKinds.includes(kind)) throw new Error('记忆分类无效。');
    bytes += Buffer.byteLength(validateText(text));
    if (bytes > maxTransferBytes) throw new Error('批量记忆不能超过 10 MiB。');
    classified ||= classifiedKinds.includes(kind);
    rows.push({ kind, text });
  }
  if (!rows.length) return [];
  return transaction(db, () => {
    if (classified) migrateClassified(db, schemaVersion(db));
    const write = prepareInsert(db);
    const createdAt = Date.now();
    return rows.map(({ kind, text }) => {
      const id = randomUUID();
      write.run(id, ...target, kind, text, null, createdAt);
      return id;
    });
  });
}
function addSource(db, scope, text, sourceId) {
  validateText(text, 512 * 1024);
  if (!sourcePattern.test(sourceId)) throw new Error('导入来源 ID 无效。');
  return transaction(db, () => {
    const args = [...validateScope(scope), sourceId];
    const filter = ' WHERE scope=? AND cube_id=? AND library=? AND source_id=? LIMIT 1';
    if (db.prepare('SELECT 1 FROM local_memories' + filter).get(...args)) return 0;
    if (schemaVersion(db) >= 2 && db.prepare('SELECT 1 FROM local_memory_trash' + filter).get(...args)) {
      throw new Error('此资料已在回收站中，请先恢复或永久删除。');
    }
    let count = 0;
    for (let start = 0; start < text.length;) {
      let end = Math.min(start + maxText, text.length);
      if (end < text.length) {
        const newline = text.lastIndexOf('\n', end - 1);
        if (newline >= start + maxText / 2) end = newline + 1;
        else if (text.charCodeAt(end) >= 0xDC00 && text.charCodeAt(end) <= 0xDFFF) end--;
      }
      insert(db, scope, text.slice(start, end), 'text', sourceId);
      start = end;
      count++;
    }
    return count;
  });
}
function record(row) {
  return { kind: row.source_id ? 'knowledge' : row.kind, memoryId: row.id, text: row.content,
    ...(row.source_id ? { sourceId: row.source_id } : {}), ...(row.deleted_at !== undefined ? { deletedAt: row.deleted_at } : {}) };
}
function list(db, scope, { kind = 'text', page = 1, limit = 5, sourceId, trash = false, includeSuperseded = false } = {}) {
  if (typeof includeSuperseded !== 'boolean') throw new Error('历史记录选项无效。');
  const offset = (page - 1) * limit;
  if (!(ordinaryKinds.includes(kind) || kind === 'knowledge') || !Number.isSafeInteger(page) || page < 1 ||
      !Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset)) throw new Error('记忆列表页码或分类无效。');
  if (sourceId !== undefined && (kind !== 'knowledge' || !sourcePattern.test(sourceId))) throw new Error('只有导入资料可按来源筛选。');
  const args = [...validateScope(scope), kind === 'knowledge' ? 'text' : kind];
  let where = `scope=? AND cube_id=? AND library=? AND kind=? AND source_id IS ${kind === 'knowledge' ? 'NOT ' : ''}NULL`;
  if (!trash && !includeSuperseded) where += ` AND ${activeFilter(db)}`;
  if (sourceId !== undefined) { where += ' AND source_id=?'; args.push(sourceId); }
  if (trash && schemaVersion(db) === 1) return { kind, page, limit, total: 0, memories: [] };
  const tableName = trash ? 'local_memory_trash' : 'local_memories';
  const deleted = trash ? ',deleted_at' : '';
  const order = trash ? 'deleted_at DESC,rowid DESC' : 'created_at DESC,rowid DESC';
  const total = db.prepare('SELECT COUNT(*) AS total FROM ' + tableName + ' WHERE ' + where).get(...args).total;
  const rows = db.prepare('SELECT id,kind,content,source_id' + deleted + ' FROM ' + tableName + ' WHERE ' + where + ' ORDER BY ' + order + ' LIMIT ? OFFSET ?').all(...args, limit, offset);
  return { kind, page, limit, total, memories: rows.map(row => trash ? record(row) : get(db, scope, row.id)) };
}
function search(db, scope, query, { kind = 'memory', limit = 5, libraries } = {}) {
  const text = validateText(query).trim();
  if (!['memory', 'knowledge', 'preference', 'tool', 'skill'].includes(kind) ||
      !Number.isInteger(limit) || limit < 1 || limit > 10) throw new Error('本地检索范围或数量无效。');
  // shortcut: literal substring scan within each library; add a text index if large local libraries need it.
  const byKind = kind !== 'memory' && kind !== 'knowledge';
  const kindArgs = byKind ? [kind] : [];
  const lookup = db.prepare(`SELECT id,kind,content,source_id FROM local_memories
      WHERE ${scopeFilter} AND instr(lower(content),lower(?))>0
        AND ${activeFilter(db)} AND source_id IS ${kind === 'knowledge' ? 'NOT ' : ''}NULL${byKind ? ' AND kind=?' : ''}
      ORDER BY created_at DESC,rowid DESC LIMIT ?`);
  const batches = (libraries ?? [scope]).map(target => lookup.all(...validateScope({ ...target, scope: scope.scope }), text, ...kindArgs, limit)
    .map(row => ({ ...record(row), ...(libraries ? { library: target.library, cubeId: target.cubeId } : {}) })));
  const memories = [];
  for (let i = 0; i < limit && memories.length < limit; i++) {
    for (const batch of batches) if (batch[i] && memories.push(batch[i]) === limit) break;
  }
  return { memories };
}
function searchTargets(scope, libraries) {
  validateScope(scope);
  const root = /^pi-(?:project|shared|session)-[a-f0-9]{64}$/;
  if (!(scope.library === 'default' ? root : /^pi-named-[a-f0-9]{64}$/).test(scope.cubeId)) throw new Error('检索范围无效。');
  if (libraries === undefined) return [scope];
  if (scope.library !== 'default' || !Array.isArray(libraries) || !libraries.length || libraries.length > 11) throw new Error('检索库无效。');
  const seen = new Set();
  return libraries.map(target => {
    if (!target || (target.scope !== undefined && target.scope !== scope.scope)) throw new Error('检索库范围无效。');
    const expected = target.library === 'default' ? scope.cubeId
      : 'pi-named-' + textHash(JSON.stringify([scope.cubeId, target.library]));
    if (seen.has(target.library) || target.cubeId !== expected) throw new Error('检索库范围无效。');
    seen.add(target.library);
    const value = { ...target, scope: scope.scope };
    validateScope(value);
    return value;
  });
}
// All lexical matches, for RRF. Public callers normally use fullTextSearch's 1..10 limit.
function fullTextRanking(db, scope, query, { kind = 'memory', libraries } = {}) {
  const text = validateText(query).trim();
  if (!['memory', 'knowledge', 'preference', 'tool', 'skill'].includes(kind)) throw new Error('本地检索分类无效。');
  const targets = searchTargets(scope, libraries);
  const byKind = kind !== 'memory' && kind !== 'knowledge';
  const tokens = [...new Set(searchTokens(text))];
  // Bound FTS expression complexity, not the number of documents considered.
  const expression = tokens.slice(0, 128).map(token => '"' + token.replaceAll('"', '""') + '"').join(' OR ');
  const indexed = schemaVersion(db) >= 4 && expression.length > 0;
  const where = `m.scope=? AND m.cube_id=? AND m.library=? AND ${activeFilter(db, 'm')}
    AND m.source_id IS ${kind === 'knowledge' ? 'NOT ' : ''}NULL${byKind ? ' AND m.kind=?' : ''}`;
  const ranked = new Map();
  if (indexed) {
    const lookup = db.prepare(`SELECT m.id,m.kind,m.content,m.source_id,m.created_at,bm25(local_memory_fts) AS rank,
        local_memory_fts.text_hash FROM local_memory_fts JOIN local_memories m ON m.rowid=local_memory_fts.rowid
        WHERE ${where} AND local_memory_fts MATCH ?`);
    for (const target of targets) {
      for (const row of lookup.all(...validateScope(target), ...(byKind ? [kind] : []), expression)) {
        if (row.text_hash !== textHash(row.content)) continue;
        ranked.set(row.id, { row, target, score: -row.rank, why: 'fts5' });
      }
    }
  }
  // Read-only v1..3, punctuation, partial words and CJK short phrases use safe
  // token/substring fallback. SQL/FTS operators in the query are always data.
  const fallback = !indexed || tokens.length > 128 || /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text) || tokens.some(token => token.length < 3);
  const normalized = text.normalize('NFKC').toLowerCase();
  if (fallback) {
    const lookup = db.prepare(`SELECT m.id,m.kind,m.content,m.source_id,m.created_at FROM local_memories m WHERE ${where}`);
    for (const target of targets) {
      for (const row of lookup.all(...validateScope(target), ...(byKind ? [kind] : []))) {
        const content = row.content.normalize('NFKC').toLowerCase();
        const words = searchTokens(row.content);
        const present = new Set(words);
        const matched = tokens.filter(token => present.has(token)).length;
        const literal = content.includes(normalized);
        if (!literal && !matched) continue;
        const existing = ranked.get(row.id);
        const score = (literal ? 2 : 0) + matched / Math.max(1, tokens.length) + matched / Math.max(1, words.length);
        ranked.set(row.id, { row, target, score: score + (existing?.score ?? 0), why: existing ? 'fts5+fallback' : 'token-fallback' });
      }
    }
  }
  return [...ranked.values()].sort((a, b) => b.score - a.score || b.row.created_at - a.row.created_at || a.row.id.localeCompare(b.row.id))
    .map(({ row, target, score, why }) => ({ ...record(row), score, why,
      ...(libraries !== undefined ? { library: target.library, cubeId: target.cubeId } : {}) }));
}
function fullTextSearch(db, scope, query, { kind = 'memory', limit = 5, libraries, debug = false } = {}) {
  validateText(query);
  if (!Number.isInteger(limit) || limit < 1 || limit > 10) throw new Error('本地检索数量无效。');
  searchTargets(scope, libraries);
  if (!['memory', 'knowledge', 'preference', 'tool', 'skill'].includes(kind)) throw new Error('本地检索分类无效。');
  // Automatic recall passes a read-only handle and must never migrate.
  if (readOnlyHandles.get(db) === false && schemaVersion(db) < 4) prepareSearchIndex(db);
  const memories = fullTextRanking(db, scope, query, { kind, libraries }).slice(0, limit);
  return { memories, ...(debug ? { debug: { mode: schemaVersion(db) >= 4 ? 'fts5' : 'readonly-fallback' } } : {}) };
}
function find(db, scope, id) {
  return db.prepare('SELECT id,kind,content,source_id FROM local_memories WHERE scope=? AND cube_id=? AND library=? AND id=?').get(...validateScope(scope), id);
}
function get(db, scope, id, kind) {
  const row = find(db, scope, id);
  if (!row || (kind && record(row).kind !== kind)) throw new Error('当前记忆库中找不到该记录。');
  const supersession = schemaVersion(db) < 4 ? undefined : db.prepare(`SELECT superseded_by FROM local_memory_supersessions WHERE ${scopeFilter} AND memory_id=?`).get(...validateScope(scope), id);
  const predecessors = schemaVersion(db) < 4 ? [] : db.prepare(`SELECT memory_id FROM local_memory_supersessions WHERE ${scopeFilter} AND superseded_by=? ORDER BY memory_id`).all(...validateScope(scope), id);
  return { ...record(row), ...(supersession ? { supersededBy: supersession.superseded_by } : {}),
    ...(predecessors.length ? { supersedes: predecessors[0].memory_id } : {}) };
}
function deleteMemory(db, scope, id, kind) {
  return transaction(db, () => {
    get(db, scope, id, kind);
    db.prepare('DELETE FROM local_memories WHERE scope=? AND cube_id=? AND library=? AND id=?').run(...validateScope(scope), id);
    if (find(db, scope, id)) throw new Error('无法回读确认删除。');
    return { deleted: true, memoryId: id };
  });
}
function deleteSource(db, scope, sourceId) {
  if (!sourcePattern.test(sourceId)) throw new Error('导入来源 ID 无效。');
  return transaction(db, () => {
    const filter = 'scope=? AND cube_id=? AND library=? AND source_id=?';
    const args = [...validateScope(scope), sourceId];
    const { changes } = db.prepare('DELETE FROM local_memories WHERE ' + filter).run(...args);
    if (!changes) throw new Error('当前记忆库中找不到该导入来源。');
    if (db.prepare('SELECT 1 FROM local_memories WHERE ' + filter + ' LIMIT 1').get(...args)) throw new Error('无法回读确认来源删除。');
    return { deleted: Number(changes), sourceId };
  });
}
function changeTrash(db, scope, action, { memoryId, sourceId, kind }) {
  if (!['trash', 'restore', 'purge'].includes(action)) throw new Error('无效的回收站操作。');
  const isSource = sourceId !== undefined;
  if (isSource && !sourcePattern.test(sourceId)) throw new Error('导入来源 ID 无效。');
  if (!isSource && (typeof memoryId !== 'string' || !memoryId || kind === 'knowledge')) throw new Error('请选择记录 ID，导入资料请按来源操作。');
  let filter = 'scope=? AND cube_id=? AND library=? AND ' + (isSource ? 'source_id=?' : 'id=? AND source_id IS NULL');
  const args = [...validateScope(scope), isSource ? sourceId : memoryId];
  if (!isSource && kind !== undefined) { filter += ' AND kind=?'; args.push(kind); }
  return transaction(db, () => {
    const toTrash = action === 'trash';
    const missing = toTrash ? '当前记忆库中找不到该记录或来源。' : '当前回收站中找不到该记录或来源。';
    if (schemaVersion(db) === 1) {
      if (!toTrash) throw new Error(missing);
      db.exec(trashSchema.join(';') + '; PRAGMA user_version = 2');
    }
    const from = toTrash ? 'local_memories' : 'local_memory_trash';
    let copied;
    if (action !== 'purge') {
      const to = toTrash ? 'local_memory_trash' : 'local_memories';
      const columns = memoryColumns + (toTrash ? ',deleted_at' : '');
      const select = memoryColumns + (toTrash ? ',?' : '');
      copied = db.prepare('INSERT INTO ' + to + '(' + columns + ') SELECT ' + select + ' FROM ' + from + ' WHERE ' + filter + ' ORDER BY rowid')
        .run(...(toTrash ? [Date.now(), ...args] : args)).changes;
    }
    const { changes } = db.prepare('DELETE FROM ' + from + ' WHERE ' + filter).run(...args);
    if (!changes) throw new Error(missing);
    if (copied !== undefined && copied !== changes) throw new Error('无法确认全部记录已移动。');
    const count = action === 'purge' ? 'deleted' : toTrash ? 'trashed' : 'restored';
    return { [count]: Number(changes), ...(isSource ? { sourceId } : { memoryId }) };
  });
}
function feedback(db, scope, id, text) {
  return transaction(db, () => {
    const previous = get(db, scope, id);
    if (previous.kind === 'knowledge') throw new Error('导入资料不能追加纠正；可以另存普通记忆。');
    if (previous.supersededBy) throw new Error('该记录已被纠正，请纠正最新记录。');
    migrateSearch(db);
    const memoryId = insert(db, scope, validateText(text), previous.kind);
    db.prepare('INSERT INTO local_memory_supersessions(scope,cube_id,library,memory_id,superseded_by) VALUES(?,?,?,?,?)')
      .run(...validateScope(scope), id, memoryId);
    return { memoryId, added: 1, updated: 0, supersedes: previous.memoryId };
  });
}
function mergeMemories(db, scope, ids, content) {
  if (!Array.isArray(ids) || ids.length < 2 || ids.length > 20 || new Set(ids).size !== ids.length) throw new Error('请选择 2–20 条不同的普通记忆。');
  validateText(content);
  return transaction(db, () => {
    const records = ids.map(id => get(db, scope, id));
    if (records.some(row => row.kind === 'knowledge' || row.supersededBy || row.kind !== records[0].kind)) throw new Error('只能合并当前库中同分类、尚未替代的普通记忆。');
    migrateSearch(db);
    const memoryId = insert(db, scope, content, records[0].kind);
    const statement = db.prepare('INSERT INTO local_memory_supersessions(scope,cube_id,library,memory_id,superseded_by) VALUES(?,?,?,?,?)');
    for (const id of ids) statement.run(...validateScope(scope), id, memoryId);
    return { memoryId, supersedes: ids, historyRetained: true };
  });
}
const snapshotFields = ['format', 'version', 'records', 'sha256'];
const snapshotRowFields = ['memoryId', 'kind', 'text', 'sourceId', 'createdAt', 'deletedAt'];
function checksum(json) { return createHash('sha256').update(json).digest('hex'); }
function validTimestamp(value) { return Number.isSafeInteger(value) && value >= 0; }
function validateSnapshotRows(records) {
  if (!Array.isArray(records) || records.length > maxTransferRecords) throw new Error('快照记录数无效或超过 10000 条。');
  const seen = new Set();
  const groups = new Map();
  for (const row of records) {
    if (!hasKeys(row, snapshotRowFields) || typeof row.memoryId !== 'string' || !memoryIdPattern.test(row.memoryId) ||
        !ordinaryKinds.includes(row.kind) || !validTimestamp(row.createdAt) ||
        (row.deletedAt !== null && !validTimestamp(row.deletedAt))) throw new Error('快照记录格式无效。');
    if (seen.has(row.memoryId)) throw new Error('快照包含重复记忆 ID。');
    seen.add(row.memoryId);
    const { sourceId, deletedAt } = row;
    validateText(row.text, maxText, sourceId !== null);
    if (sourceId === null) continue;
    if (typeof sourceId !== 'string' || !sourcePattern.test(sourceId) || row.kind !== 'text') {
      throw new Error('快照资料来源格式无效。');
    }
    const group = groups.get(sourceId);
    if (group && group.deletedAt !== deletedAt) throw new Error('同一资料来源的记录必须具有一致的回收状态和时间。');
    if (group) group.ids.push(row.memoryId);
    else groups.set(sourceId, { deletedAt, ids: [row.memoryId] });
  }
  return groups;
}
function snapshotTables(version) {
  return version >= 2 ? ['local_memories', 'local_memory_trash'] : ['local_memories'];
}
function snapshotColumns(trash) {
  return `id AS memoryId,kind,content AS text,source_id AS sourceId,created_at AS createdAt,${trash ? 'deleted_at' : 'NULL'} AS deletedAt`;
}
function validateSupersessions(edges, records = []) {
  if (!Array.isArray(edges) || edges.length > maxTransferRecords) throw new Error('快照纠正历史无效或超过 10000 条。');
  const links = new Map();
  const successors = new Set();
  const rows = new Map(records.map(row => [row.memoryId, row]));
  for (const edge of edges) {
    if (!hasKeys(edge, ['memoryId', 'supersededBy']) || typeof edge.memoryId !== 'string' || typeof edge.supersededBy !== 'string' || !memoryIdPattern.test(edge.memoryId) ||
        !memoryIdPattern.test(edge.supersededBy) || edge.memoryId === edge.supersededBy ||
        links.has(edge.memoryId) || successors.has(edge.supersededBy)) throw new Error('快照纠正关系无效。');
    const before = rows.get(edge.memoryId); const after = rows.get(edge.supersededBy);
    if (before?.sourceId || after?.sourceId || (before && after && before.kind !== after.kind)) throw new Error('快照纠正分类无效。');
    links.set(edge.memoryId, edge.supersededBy); successors.add(edge.supersededBy);
  }
  const done = new Set();
  for (const id of links.keys()) {
    const chain = new Set(); let current = id;
    while (links.has(current) && !done.has(current)) {
      if (chain.has(current)) throw new Error('快照纠正历史包含循环。');
      chain.add(current); current = links.get(current);
    }
    for (const visited of chain) done.add(visited);
  }
}
function scopedSupersessions(db, target) {
  return schemaVersion(db) < 4 ? [] : db.prepare(`SELECT memory_id AS memoryId,superseded_by AS supersededBy
    FROM local_memory_supersessions WHERE ${scopeFilter} ORDER BY memory_id`).all(...target);
}
function planSupersessions(db, target, edges, records) {
  const existing = scopedSupersessions(db, target);
  const known = new Map(existing.map(edge => [edge.memoryId, edge.supersededBy]));
  const pending = [];
  let conflicts = 0;
  for (const edge of edges) {
    if (known.has(edge.memoryId)) {
      if (known.get(edge.memoryId) !== edge.supersededBy) conflicts++;
      continue;
    }
    let invalid = false;
    for (const id of [edge.memoryId, edge.supersededBy]) {
      for (const table of snapshotTables(schemaVersion(db))) {
        const row = db.prepare(`SELECT scope,cube_id,library,source_id FROM ${table} WHERE id=?`).get(id);
        if (row && (row.scope !== target[0] || row.cube_id !== target[1] || row.library !== target[2] || row.source_id !== null)) invalid = true;
      }
    }
    if (invalid) conflicts++;
    else pending.push(edge);
  }
  if (!conflicts) validateSupersessions([...existing, ...pending], records);
  return { pending, conflicts };
}
function exportSnapshot(db, scope) {
  const target = validateScope(scope);
  return transaction(db, () => {
    const supersessions = scopedSupersessions(db, target);
    const version = supersessions.length ? 2 : 1;
    const records = [];
    let bytes = 200 + Buffer.byteLength(JSON.stringify(supersessions));
    for (const [index, tableName] of snapshotTables(schemaVersion(db)).entries()) {
      const rows = db.prepare(`SELECT ${snapshotColumns(index === 1)} FROM ${tableName} WHERE ${scopeFilter} ORDER BY rowid LIMIT ?`);
      for (const row of rows.iterate(...target, maxTransferRecords + 1 - records.length)) {
        if (records.length === maxTransferRecords) throw new Error('快照超过 10000 条，请缩小范围。');
        bytes += Buffer.byteLength(JSON.stringify(row)) + (records.length ? 1 : 0);
        if (bytes > maxTransferBytes) throw new Error('快照超过 10 MiB，请缩小范围。');
        records.push(row);
      }
    }
    validateSnapshotRows(records);
    validateSupersessions(supersessions, records);
    const payload = version === 1 ? records : { records, supersessions };
    const content = JSON.stringify({ format: snapshotFormat, version, records,
      ...(version === 2 ? { supersessions } : {}), sha256: checksum(JSON.stringify(payload)) });
    if (Buffer.byteLength(content) > maxTransferBytes) throw new Error('快照超过 10 MiB，请缩小范围。');
    return content;
  }, true);
}
function decodeSnapshot(content) {
  if (typeof content !== 'string' || content.length > maxTransferBytes || Buffer.byteLength(content) > maxTransferBytes) {
    throw new Error('请选择不超过 10 MiB 的记忆快照或内容备份。');
  }
  let snapshot;
  try { snapshot = JSON.parse(content); } catch { throw new Error('记忆快照或内容备份不是有效 JSON。'); }
  if (snapshot?.format !== snapshotFormat) {
    const createdAt = Date.now();
    const records = decodeBackup(content).map(({ memoryId, kind, text }) => (
      { memoryId, kind, text, sourceId: null, createdAt, deletedAt: null }
    ));
    return { records, groups: validateSnapshotRows(records), format: 'legacy' };
  }
  if (![1, 2].includes(snapshot.version) || !hasKeys(snapshot, snapshot.version === 2 ? [...snapshotFields, 'supersessions'] : snapshotFields) ||
      typeof snapshot.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(snapshot.sha256)) throw new Error('不支持的记忆快照格式或版本。');
  const { records } = snapshot;
  const supersessions = snapshot.version === 2 ? snapshot.supersessions : [];
  const groups = validateSnapshotRows(records);
  validateSupersessions(supersessions, records);
  const payload = snapshot.version === 1 ? records : { records, supersessions };
  if (snapshot.sha256 !== checksum(JSON.stringify(payload))) throw new Error('记忆快照内容校验失败。');
  return { records, groups, supersessions, format: 'snapshot' };
}
function planImport(db, target, version, { records, groups, format }) {
  const tables = snapshotTables(version).map((tableName, index) => ({
    scoped: db.prepare(`SELECT ${snapshotColumns(index === 1)} FROM ${tableName} WHERE ${scopeFilter} AND id=?`),
    exists: db.prepare(`SELECT 1 FROM ${tableName} WHERE id=?`),
    sourceCount: db.prepare(`SELECT COUNT(*) AS total FROM ${tableName} WHERE ${scopeFilter} AND source_id=?`),
  }));
  const disposition = new Map();
  for (const row of records) {
    const home = row.deletedAt === null ? 0 : 1;
    const current = tables[home]?.scoped.get(...target, row.memoryId);
    let state = 'add';
    if (tables[1 - home]?.exists.get(row.memoryId)) state = 'conflict';
    else if (current) {
      const same = current.kind === row.kind && current.text === row.text && current.sourceId === row.sourceId &&
        current.deletedAt === row.deletedAt && (format === 'legacy' || current.createdAt === row.createdAt);
      state = same ? 'skip' : 'conflict';
    } else if (tables[home]?.exists.get(row.memoryId)) state = 'conflict';
    disposition.set(row.memoryId, state);
  }
  let sourceConflicts = 0;
  for (const [sourceId, { ids }] of groups) {
    const count = tables.reduce((total, table) => total + table.sourceCount.get(...target, sourceId).total, 0);
    const allNew = count === 0 && ids.every(id => disposition.get(id) === 'add');
    const allPresent = count === ids.length && ids.every(id => disposition.get(id) === 'skip');
    if (allNew || allPresent) continue;
    sourceConflicts++;
    for (const id of ids) disposition.set(id, 'conflict');
  }
  const pending = [];
  let skipped = 0;
  for (const row of records) {
    const state = disposition.get(row.memoryId);
    if (state === 'add') pending.push(row);
    else if (state === 'skip') skipped++;
  }
  return { pending, skipped, conflicts: records.length - pending.length - skipped, sourceConflicts };
}
function importSnapshot(db, scope, content, { preview = false, upstreamOwner, review } = {}) {
  const target = validateScope(scope);
  if (typeof preview !== 'boolean') throw new Error('记忆快照预览选项无效。');
  let snapshot;
  if (upstreamOwner !== undefined) {
    const records = require('./upstream-import.cjs').selectedRows(content, upstreamOwner, scope.cubeId);
    snapshot = { records, groups: validateSnapshotRows(records), format: 'upstream' };
  } else snapshot = decodeSnapshot(content);
  return transaction(db, () => {
    const version = schemaVersion(db);
    const plan = planImport(db, target, version, snapshot);
    const edges = planSupersessions(db, target, snapshot.supersessions ?? [], snapshot.records);
    const { pending, skipped, sourceConflicts } = plan;
    const conflicts = plan.conflicts + edges.conflicts;
    const summary = { format: snapshot.format, preview, total: snapshot.records.length, added: pending.length, skipped, conflicts, sourceConflicts,
      ...(snapshot.supersessions?.length ? { supersessions: snapshot.supersessions.length } : {}) };
    const result = review ? review(summary, pending.map(row => row.memoryId)) : summary;
    if (preview) return result;
    if (conflicts) {
      const error = new Error(sourceConflicts ? '记忆快照包含冲突或不完整的资料来源，未导入任何记录。' : '记忆快照包含冲突的记录 ID，未导入任何记录。');
      error.code = 'LOCAL_IMPORT_CONFLICT';
      error.result = { ...result, added: 0 };
      throw error;
    }
    const hasTrash = pending.some(row => row.deletedAt !== null);
    if (pending.some(row => classifiedKinds.includes(row.kind))) migrateClassified(db, version);
    else if (hasTrash && version === 1) db.exec(trashSchema.join(';') + '; PRAGMA user_version = 2');
    if (edges.pending.length) migrateSearch(db);
    const write = prepareInsert(db);
    const writeTrash = hasTrash ? prepareInsert(db, true) : null;
    for (const row of pending) {
      const args = [row.memoryId, ...target, row.kind, row.text, row.sourceId, row.createdAt];
      if (row.deletedAt === null) write.run(...args);
      else writeTrash.run(...args, row.deletedAt);
    }
    if (edges.pending.length) {
      const link = db.prepare('INSERT INTO local_memory_supersessions(scope,cube_id,library,memory_id,superseded_by) VALUES(?,?,?,?,?)');
      for (const edge of edges.pending) link.run(...target, edge.memoryId, edge.supersededBy);
    }
    return result;
  }, preview);
}
module.exports = { normalizeDirectory, storageStatus, initialize, withLocalStore, add, addBatch, addSource, list, search, get,
  fullTextSearch, fullTextRanking, prepareSearchIndex, indexStatus,
  deleteMemory, deleteSource, changeTrash, feedback, mergeMemories, exportSnapshot, importSnapshot };
