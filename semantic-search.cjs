const { createHash, randomUUID } = require('node:crypto');
const { addAbortListener } = require('node:events');
const { lstat, open } = require('node:fs/promises');
const path = require('node:path');
const { TextDecoder } = require('node:util');
const local = require('./local-memory.cjs');
const { requestModelJson } = require('./model-connections.cjs');

const databaseName = 'memos-local.sqlite';
const configName = 'semantic-embedding.json';
const maxText = 4000;
const maxEmbedBatch = 128;
const testEmbeddingKeys = new WeakMap();
const maxDimension = 4096;
const requestBatchSize = 8;
const maxResponseBytes = 1024 * 1024;
const maxConfigBytes = 4096;
const scopePattern = /^[a-f0-9]{64}$/;
const rootCubePattern = /^pi-(?:project|shared|session)-[a-f0-9]{64}$/;
const namedCubePattern = /^pi-named-[a-f0-9]{64}$/;
const libraryPattern = /^[A-Za-z0-9\u3400-\u9fff][A-Za-z0-9_\u3400-\u9fff-]{0,39}$/;
const idPattern = /^[A-Za-z0-9_-]{1,180}$/;
const sourcePattern = /^pi-desktop-file-[a-f0-9]{64}$/;
const ordinaryKinds = ['text', 'preference', 'tool', 'skill'];
const searchKinds = ['memory', 'knowledge', 'preference', 'tool', 'skill'];

function error(code, message) {
  return Object.assign(new Error(message), { code });
}

function storeDirectory(directory, dbPath) {
  if ((directory === undefined) === (dbPath === undefined)) {
    throw error('semantic_invalid_input', '请提供记忆库目录或 memos-local.sqlite 的路径。');
  }
  if (directory !== undefined) return directory;
  if (typeof dbPath === 'string' && dbPath.length <= 1024 + 1 + databaseName.length) {
    const route = process.platform === 'win32' ? dbPath.replaceAll('/', '\\') : dbPath;
    if (route.endsWith(path.sep + databaseName)) return path.dirname(route);
  }
  throw error('semantic_invalid_input', '记忆库文件名必须是 memos-local.sqlite。');
}

function scopedTargets(scope, libraries) {
  const invalid = () => error('semantic_invalid_scope', '语义检索的记忆范围或选定库无效。');
  const { scope: owner, cubeId, library } = scope ?? {};
  const cubePattern = library === 'default' ? rootCubePattern : namedCubePattern;
  if (typeof owner !== 'string' || !scopePattern.test(owner) || typeof library !== 'string' ||
      !libraryPattern.test(library) || typeof cubeId !== 'string' || !cubePattern.test(cubeId)) throw invalid();
  if (libraries === undefined) return [{ owner, cubeId, library }];
  if (library !== 'default' || !Array.isArray(libraries) || !libraries.length || libraries.length > 11) throw invalid();

  // The caller selects configured names. Verify that each selected cube belongs to this root.
  const seen = new Set();
  const targets = [];
  for (const target of libraries) {
    const name = target?.library;
    if (typeof name !== 'string' || !libraryPattern.test(name) || seen.has(name) ||
        (target.scope !== undefined && target.scope !== owner)) throw invalid();
    const expected = name === 'default' ? cubeId
      : 'pi-named-' + createHash('sha256').update(JSON.stringify([cubeId, name])).digest('hex');
    if (target.cubeId !== expected) throw invalid();
    seen.add(name);
    targets.push({ owner, cubeId: expected, library: name });
  }
  return targets;
}

function validText(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxText &&
    !value.includes('\0') && value.isWellFormed();
}

function candidatesFromDb(db, targets, kind) {
  const byKind = kind !== 'memory' && kind !== 'knowledge';
  const modern = db.prepare('PRAGMA user_version').get().user_version >= 4;
  const active = modern ? `AND NOT EXISTS (SELECT 1 FROM local_memory_supersessions s WHERE
    s.scope=m.scope AND s.cube_id=m.cube_id AND s.library=m.library AND s.memory_id=m.id)` : '';
  const lookup = db.prepare(`SELECT id,kind,content,source_id FROM local_memories m
    WHERE scope=? AND cube_id=? AND library=? ${active}
      AND source_id IS ${kind === 'knowledge' ? 'NOT ' : ''}NULL${byKind ? ' AND kind=?' : ''}`);
  const candidates = [];
  for (const { owner, cubeId, library } of targets) {
    for (const row of lookup.all(owner, cubeId, library, ...(byKind ? [kind] : []))) {
      if (typeof row.id !== 'string' || !idPattern.test(row.id) || !validText(row.content) ||
          !ordinaryKinds.includes(row.kind) || (row.source_id !== null && !sourcePattern.test(row.source_id))) {
        throw error('semantic_invalid_record', '本地记忆记录格式无效。');
      }
      candidates.push({ id: row.id, kind: row.kind, text: row.content, sourceId: row.source_id, library, cubeId });
    }
  }
  return candidates.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
function readCandidates(directory, targets, kind) {
  return local.withLocalStore(directory, {}, db => {
    db.exec('BEGIN');
    try { const rows = candidatesFromDb(db, targets, kind); db.exec('COMMIT'); return rows; }
    catch (cause) { db.exec('ROLLBACK'); throw cause; }
  });
}

function sameCandidate(a, b) {
  return a.id === b.id && a.kind === b.kind && a.text === b.text && a.sourceId === b.sourceId && a.library === b.library && a.cubeId === b.cubeId;
}

function invalidEmbedding() {
  return error('semantic_invalid_embedding', '本地模型返回了无效或不一致的嵌入向量。');
}

function unitVector(input, dimensions) {
  if ((!Array.isArray(input) && !(input instanceof Float32Array) && !(input instanceof Float64Array)) ||
      input.length < 1 || input.length > maxDimension || (dimensions !== undefined && input.length !== dimensions)) {
    throw invalidEmbedding();
  }
  const vector = new Float64Array(input.length);
  let scale = 0;
  for (let i = 0; i < vector.length; i++) {
    const value = input[i];
    if (!Number.isFinite(value)) throw invalidEmbedding();
    vector[i] = value;
    scale = Math.max(scale, Math.abs(value));
  }
  if (scale === 0) throw invalidEmbedding();
  let squaredNorm = 0;
  for (let i = 0; i < vector.length; i++) {
    vector[i] /= scale;
    squaredNorm += vector[i] ** 2;
  }
  const norm = Math.sqrt(squaredNorm);
  for (let i = 0; i < vector.length; i++) vector[i] /= norm;
  return vector;
}

function cosine(a, b) {
  let score = 0;
  for (let i = 0; i < a.length; i++) score += a[i] * b[i];
  return Math.max(-1, Math.min(1, score));
}

async function callEmbed(embed, texts, signal) {
  let listener;
  try {
    signal?.throwIfAborted();
    if (!signal) return await embed(texts, signal);
    const aborted = new Promise((_, reject) => {
      listener = addAbortListener(signal, () => reject(signal.reason));
    });
    return await Promise.race([aborted, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return embed(texts, signal);
    })]);
  } catch (cause) {
    signal?.throwIfAborted();
    if (['semantic_embedding_unavailable', 'semantic_invalid_embedding', 'semantic_embedding_failed'].includes(cause?.code)) throw cause;
    throw error('semantic_embedding_failed', '本地嵌入模型调用失败。');
  } finally {
    listener?.[Symbol.dispose]();
  }
}

function hash(text) { return createHash('sha256').update(text).digest('hex'); }
function modelKey(embeddingKey, embed) {
  if (embeddingKey === undefined && (process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'test')) {
    // Legacy injected test functions never share a model namespace, even across
    // processes. Production callers MUST identify endpoint + model + revision.
    if (!testEmbeddingKeys.has(embed)) testEmbeddingKeys.set(embed, 'test-only:' + randomUUID());
    return testEmbeddingKeys.get(embed);
  }
  if (typeof embeddingKey !== 'string' || !embeddingKey.trim() || embeddingKey.length > 512 || /[\u0000-\u001f\u007f]/.test(embeddingKey)) {
    throw error('semantic_invalid_input', '请提供标识嵌入服务、模型及版本的 embeddingKey。');
  }
  return hash(embeddingKey);
}
function unchanged(current, candidates) {
  if (current.length !== candidates.length || current.some((row, index) => !sameCandidate(row, candidates[index]))) {
    throw error('semantic_candidates_changed', '语义检索期间本地记忆已更改，请重试。');
  }
}
function loadVectors(db, owner, candidates, key, dimensions) {
  const lookup = db.prepare(`SELECT dimension,vector FROM local_memory_vectors
    WHERE embedding_key=? AND scope=? AND cube_id=? AND library=? AND memory_id=? AND text_hash=?`);
  const vectors = new Map();
  for (const candidate of candidates) {
    const row = lookup.get(key, owner, candidate.cubeId, candidate.library, candidate.id, hash(candidate.text));
    if (!row) continue;
    if (row.dimension !== dimensions) throw invalidEmbedding();
    let value;
    try { value = JSON.parse(row.vector); } catch { throw invalidEmbedding(); }
    vectors.set(candidate.id, unitVector(value, dimensions));
  }
  return vectors;
}
function resultRecord(candidate, libraries) {
  return { kind: candidate.sourceId ? 'knowledge' : candidate.kind, memoryId: candidate.id, text: candidate.text,
    ...(candidate.sourceId ? { sourceId: candidate.sourceId } : {}),
    ...(libraries !== undefined ? { library: candidate.library, cubeId: candidate.cubeId } : {}) };
}
function rankResults(candidates, vectors, queryVector, lexical, libraries, limit, mode) {
  const semantic = candidates.filter(candidate => vectors.has(candidate.id)).map(candidate => ({
    candidate, cosine: cosine(queryVector, vectors.get(candidate.id)),
  })).sort((a, b) => b.cosine - a.cosine || a.candidate.id.localeCompare(b.candidate.id));
  const ranks = new Map(semantic.map((item, i) => [item.candidate.id, { ...item, semanticRank: i + 1 }]));
  if (mode === 'hybrid') {
    const current = new Map(candidates.map(candidate => [candidate.id, candidate]));
    lexical.forEach((record, i) => {
      const candidate = current.get(record.memoryId);
      if (!candidate) return;
      const item = ranks.get(candidate.id) ?? { candidate };
      item.fullTextRank = i + 1;
      ranks.set(candidate.id, item);
    });
  }
  return [...ranks.values()].map(item => ({ ...item, score: mode === 'hybrid'
    ? (item.semanticRank ? 1 / (60 + item.semanticRank) : 0) + (item.fullTextRank ? 1 / (60 + item.fullTextRank) : 0)
    : item.cosine })).sort((a, b) => b.score - a.score || a.candidate.id.localeCompare(b.candidate.id))
    .slice(0, limit).map(item => ({ ...resultRecord(item.candidate, libraries), score: item.score,
      why: mode === 'hybrid' ? { method: 'rrf', semanticRank: item.semanticRank ?? null, fullTextRank: item.fullTextRank ?? null }
        : { method: 'cosine' } }));
}
/** embed(texts, signal): at most 128 inputs per call, query first; no document ceiling. */
async function semanticSearch({ dbPath, directory, scope, libraries, query, kind = 'memory', limit = 5,
  signal, embed, embeddingKey, mode = 'semantic', checkScope, debug = false } = {}) {
  signal?.throwIfAborted();
  const dir = storeDirectory(directory, dbPath);
  const targets = scopedTargets(scope, libraries);
  if (!validText(query) || !query.trim() || !searchKinds.includes(kind) || !Number.isInteger(limit) || limit < 1 || limit > 10 ||
      !['semantic', 'hybrid'].includes(mode) || (checkScope !== undefined && typeof checkScope !== 'function')) {
    throw error('semantic_invalid_input', '语义检索词、分类或结果数量无效。');
  }
  if (typeof embed !== 'function') throw error('semantic_embedding_unavailable', '请配置本地嵌入模型后再使用语义检索。');
  const key = modelKey(embeddingKey, embed);
  const check = async () => {
    signal?.throwIfAborted();
    if (checkScope && await checkScope() === false) throw error('semantic_scope_changed', '检索范围已改变，请重试。');
    signal?.throwIfAborted();
  };
  await check();
  const candidates = readCandidates(dir, targets, kind);
  if (!candidates.length) return { memories: [] };
  // This is an explicit search, not status or automatic recall. Migration is
  // transactional and has no provider dependency. No handle survives an await.
  local.withLocalStore(dir, { write: true, beforeWrite: () => signal?.throwIfAborted() }, db => local.prepareSearchIndex(db));
  const state = local.withLocalStore(dir, {}, db => {
    const dimension = db.prepare('SELECT dimension FROM local_embedding_models WHERE embedding_key=?').get(key)?.dimension;
    return { dimension, vectors: dimension ? loadVectors(db, scope.scope, candidates, key, dimension) : new Map() };
  });
  const missing = candidates.filter(candidate => !state.vectors.has(candidate.id));
  const pending = [query.trim(), ...missing.map(candidate => candidate.text)];
  const output = [];
  let dimension = state.dimension;
  for (let offset = 0; offset < pending.length; offset += maxEmbedBatch) {
    await check();
    const input = pending.slice(offset, offset + maxEmbedBatch);
    const batch = await callEmbed(embed, input, signal);
    await check();
    if (!Array.isArray(batch) || batch.length !== input.length) throw invalidEmbedding();
    for (const raw of batch) {
      const vector = unitVector(raw, dimension);
      dimension ??= vector.length;
      output.push(vector);
    }
  }
  const queryVector = output[0];
  missing.forEach((candidate, index) => state.vectors.set(candidate.id, output[index + 1]));
  await check();
  // Recheck ALL candidates and scope immediately before committing any vectors
  // or publishing results. Failed/cancelled/changed requests publish no cache.
  return local.withLocalStore(dir, { write: true, beforeWrite: () => signal?.throwIfAborted() }, db => {
    db.exec('BEGIN IMMEDIATE');
    try {
      signal?.throwIfAborted();
      unchanged(candidatesFromDb(db, targets, kind), candidates);
      const known = db.prepare('SELECT dimension FROM local_embedding_models WHERE embedding_key=?').get(key);
      if (known && known.dimension !== dimension) throw invalidEmbedding();
      db.prepare('INSERT OR IGNORE INTO local_embedding_models(embedding_key,dimension) VALUES(?,?)').run(key, dimension);
      const write = db.prepare(`INSERT OR REPLACE INTO local_memory_vectors
        (embedding_key,scope,cube_id,library,memory_id,text_hash,dimension,vector) VALUES(?,?,?,?,?,?,?,?)`);
      for (const candidate of missing) write.run(key, scope.scope, candidate.cubeId, candidate.library, candidate.id,
        hash(candidate.text), dimension, JSON.stringify(Array.from(state.vectors.get(candidate.id))));
      const writeQuery = db.prepare(`INSERT OR REPLACE INTO local_query_vectors
        (embedding_key,scope,cube_id,library,query_hash,dimension,vector,created_at) VALUES(?,?,?,?,?,?,?,?)`);
      for (const target of targets) {
        writeQuery.run(key, target.owner, target.cubeId, target.library, hash(query.trim()), dimension, JSON.stringify(Array.from(queryVector)), Date.now());
        db.prepare(`DELETE FROM local_query_vectors WHERE embedding_key=? AND scope=? AND cube_id=? AND library=? AND query_hash NOT IN
          (SELECT query_hash FROM local_query_vectors WHERE embedding_key=? AND scope=? AND cube_id=? AND library=? ORDER BY created_at DESC,query_hash LIMIT 256)`)
          .run(key, target.owner, target.cubeId, target.library, key, target.owner, target.cubeId, target.library);
      }
      const lexical = mode === 'hybrid' ? local.fullTextRanking(db, scope, query, { kind, libraries }) : [];
      const memories = rankResults(candidates, state.vectors, queryVector, lexical, libraries, limit, mode);
      signal?.throwIfAborted();
      db.exec('COMMIT');
      return { memories, ...(debug ? { debug: { mode, candidates: candidates.length, embedded: missing.length, cached: candidates.length - missing.length } } : {}) };
    } catch (cause) { db.exec('ROLLBACK'); throw cause; }
  });
}
/** Read-only local recall: use an exact previously cached query/model, else FTS.
 * Never calls a provider, migrates a database, or guesses a model namespace. */
function cachedSearch({ directory, scope, query, kind = 'memory', limit = 5, libraries, embeddingKey } = {}) {
  const targets = scopedTargets(scope, libraries);
  if (!validText(query) || !query.trim() || !searchKinds.includes(kind) || !Number.isInteger(limit) || limit < 1 || limit > 10) {
    throw error('semantic_invalid_input', '本地检索词、分类或结果数量无效。');
  }
  const key = embeddingKey === undefined ? undefined : modelKey(embeddingKey);
  return local.withLocalStore(directory, {}, db => {
    db.exec('BEGIN');
    try {
      const lexical = local.fullTextRanking(db, scope, query, { kind, libraries });
      let memories = lexical.slice(0, limit);
      if (key && db.prepare('PRAGMA user_version').get().user_version >= 4) {
        const dimension = db.prepare('SELECT dimension FROM local_embedding_models WHERE embedding_key=?').get(key)?.dimension;
        const rows = targets.map(target => db.prepare(`SELECT dimension,vector FROM local_query_vectors
          WHERE embedding_key=? AND scope=? AND cube_id=? AND library=? AND query_hash=?`)
          .get(key, target.owner, target.cubeId, target.library, hash(query.trim())));
        if (dimension && rows.every(row => row?.dimension === dimension) && rows.every(row => row.vector === rows[0].vector)) {
          let raw;
          try { raw = JSON.parse(rows[0].vector); } catch { throw invalidEmbedding(); }
          const candidates = candidatesFromDb(db, targets, kind);
          const vectors = loadVectors(db, scope.scope, candidates, key, dimension);
          memories = rankResults(candidates, vectors, unitVector(raw, dimension), lexical, libraries, limit, 'hybrid');
        }
      }
      db.exec('COMMIT');
      return { memories };
    } catch (cause) { db.exec('ROLLBACK'); throw cause; }
  });
}

function validEmbeddingConfig(port, model) {
  return Number.isInteger(port) && port >= 1 && port <= 65535 &&
    typeof model === 'string' && model.length <= 240 && Boolean(model.trim()) && model.trim() === model &&
    !/[\u0000-\u001f\u007f]/.test(model) && model.isWellFormed();
}

async function readEmbeddingConfig(pi) {
  const invalidSettings = () => error('semantic_embedding_unavailable', '请在插件设置中同时填写有效的本机嵌入服务端口和模型。');
  let settings;
  try { settings = await pi.plugin.getSettings?.(); }
  catch { throw invalidSettings(); }
  const { semanticEmbeddingPort: port, semanticEmbeddingModel: model } = settings ?? {};
  // The numeric setting can use zero as its unset value.
  const portIsSet = port !== undefined && port !== null && port !== '' && port !== 0;
  const modelIsSet = model !== undefined && model !== null && model !== '';
  if (portIsSet || modelIsSet) {
    if (!validEmbeddingConfig(port, model)) throw invalidSettings();
    return { port, model };
  }

  const unavailable = () => error('semantic_embedding_unavailable',
    `请在插件设置中填写本机嵌入服务端口和模型，或在插件数据目录的 ${configName} 中设置 port 和 model。`);
  const configPath = path.join(await pi.plugin.getDataPath(), configName);
  let file;
  try {
    const before = await lstat(configPath);
    if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1 || before.size > maxConfigBytes) throw unavailable();
    file = await open(configPath, 'r');
    const opened = await file.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
        opened.nlink !== 1 || opened.size > maxConfigBytes) throw unavailable();
    const buffer = Buffer.alloc(maxConfigBytes + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > maxConfigBytes) throw unavailable();
    const config = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)));
    if (!config || !Object.hasOwn(config, 'port') || !Object.hasOwn(config, 'model') || Object.keys(config).length !== 2 ||
        !validEmbeddingConfig(config.port, config.model)) throw unavailable();
    return config;
  } catch {
    throw unavailable();
  } finally {
    await file?.close();
  }
}

async function localEmbeddingIdentity(pi) {
  const { port, model } = await readEmbeddingConfig(pi);
  return hash(JSON.stringify(['http://127.0.0.1:' + port, model, 'local-embedding-v1']));
}

function parseEmbeddingBatch(response, limit, size, model) {
  if (response?.status !== 200) {
    throw error('semantic_embedding_failed', '本机嵌入服务未成功响应，请检查服务和模型配置。');
  }
  const encoded = response.bodyBase64;
  if (typeof encoded !== 'string' || encoded.length > Math.ceil(limit / 3) * 4 || encoded.length % 4 !== 0) throw invalidEmbedding();
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > limit || bytes.toString('base64') !== encoded) throw invalidEmbedding();
  let payload;
  try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw invalidEmbedding(); }
  return embeddingVectors(payload, size, model);
}

function embeddingVectors(payload, size, model) {
  const data = payload?.data;
  if (payload?.model !== model || !Array.isArray(data) || data.length !== size) throw invalidEmbedding();
  const vectors = new Array(size);
  for (const item of data) {
    if (!item || !Number.isInteger(item.index) || item.index < 0 || item.index >= size || vectors[item.index] !== undefined ||
        !Array.isArray(item.embedding) || item.embedding.length < 1 || item.embedding.length > maxDimension ||
        !item.embedding.every(Number.isFinite)) throw invalidEmbedding();
    vectors[item.index] = item.embedding;
  }
  return vectors;
}

/** Use an explicitly configured local OpenAI-compatible embedding server. The only address is 127.0.0.1. */
async function embedLocally(pi, texts, signal, expectedIdentity) {
  signal?.throwIfAborted();
  if (!Array.isArray(texts) || !texts.length || texts.length > maxEmbedBatch || !Array.from(texts).every(validText)) {
    throw error('semantic_invalid_input', '嵌入文本或数量无效。');
  }
  const { port, model } = await readEmbeddingConfig(pi);
  if (expectedIdentity !== undefined && expectedIdentity !== hash(JSON.stringify(['http://127.0.0.1:' + port, model, 'local-embedding-v1']))) {
    throw error('semantic_scope_changed', '本地嵌入配置已改变，请重试。');
  }
  signal?.throwIfAborted();
  let capabilities;
  try { capabilities = await pi.net?.getCapabilities?.(); }
  catch { /* A host without capability detection cannot be used for embeddings. */ }
  if (!capabilities?.fetchRedirectModes?.includes('error') || capabilities.binaryResponseBody !== true ||
      !Number.isSafeInteger(capabilities.maxResponseBodyBytes) || capabilities.maxResponseBodyBytes < 1) {
    throw error('semantic_embedding_unavailable', '请升级到支持禁止重定向和限制响应大小的 PI-Desktop 版本。');
  }
  const responseLimit = Math.min(maxResponseBytes, capabilities.maxResponseBodyBytes);
  const vectors = [];
  for (let offset = 0; offset < texts.length; offset += requestBatchSize) {
    signal?.throwIfAborted();
    const input = texts.slice(offset, offset + requestBatchSize);
    let response;
    try {
      response = await pi.net.fetch({ url: `http://127.0.0.1:${port}/v1/embeddings`, method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, input, encoding_format: 'float' }),
        redirect: 'error', timeoutMs: 15000, responseType: 'base64', maxResponseBytes: responseLimit });
    } catch {
      signal?.throwIfAborted();
      throw error('semantic_embedding_failed', '无法访问本机嵌入服务，请检查服务和模型配置。');
    }
    signal?.throwIfAborted();
    vectors.push(...parseEmbeddingBatch(response, responseLimit, input.length, model));
  }
  return vectors;
}

async function embedWithModel(pi, texts, signal, connection, check) {
  signal?.throwIfAborted();
  if (!Array.isArray(texts) || !texts.length || texts.length > maxEmbedBatch || !Array.from(texts).every(validText)) {
    throw error('semantic_invalid_input', '嵌入文本或数量无效。');
  }
  const vectors = [];
  for (let offset = 0; offset < texts.length; offset += requestBatchSize) {
    const input = texts.slice(offset, offset + requestBatchSize);
    const payload = { model: connection.model, input, encoding_format: 'float' };
    let result;
    try {
      result = await requestModelJson(pi, 'embedding', connection, '/embeddings', { payload, signal, check, maxResponseBytes, timeoutMs: 15000 });
    } catch (cause) {
      signal?.throwIfAborted();
      throw error('semantic_embedding_failed', cause?.message || '已选嵌入模型调用失败。');
    }
    vectors.push(...embeddingVectors(result, input.length, connection.model));
  }
  return vectors;
}

module.exports = { semanticSearch, cachedSearch, localEmbeddingIdentity, embedLocally, embedWithModel };
