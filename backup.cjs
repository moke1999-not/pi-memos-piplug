const { createHash } = require('node:crypto');

const format = 'pi-desktop-memos-content';
const maxBytes = 10 * 1024 * 1024;
const maxRecords = 10000;
const kinds = ['text', 'preference'];
function digest(records) { return createHash('sha256').update(JSON.stringify(records)).digest('hex'); }
function validateRecords(records) {
  if (!Array.isArray(records) || records.length > maxRecords) throw new Error('备份记录数无效或超过 10000 条。');
  const seen = new Set();
  for (const record of records) {
    if (!record || !kinds.includes(record.kind) || typeof record.memoryId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,180}$/.test(record.memoryId) || typeof record.text !== 'string' ||
      !record.text.trim() || record.text.length > 1000000 || record.text.includes('\0')) throw new Error('备份记录格式无效。');
    const key = record.kind + ':' + record.memoryId;
    if (seen.has(key)) throw new Error('备份包含重复记录。');
    seen.add(key);
  }
}
function encodeBackup(records, source) {
  validateRecords(records);
  const content = JSON.stringify({ format, version: 1, createdAt: new Date().toISOString(), source,
    semantics: 'content-only; restore re-extracts text; IDs, edges, embeddings and revisions are not restored',
    records, sha256: digest(records) }, null, 2);
  if (Buffer.byteLength(content) > maxBytes) throw new Error('备份超过 10 MiB，请缩小范围。');
  return content;
}
function decodeBackup(content) {
  if (typeof content !== 'string' || Buffer.byteLength(content) > maxBytes) throw new Error('请选择不超过 10 MiB 的内容备份。');
  let value;
  try { value = JSON.parse(content); } catch { throw new Error('备份不是有效 JSON。'); }
  if (value?.format !== format || value.version !== 1) throw new Error('不支持的 MemOS 备份格式或版本。');
  validateRecords(value.records);
  if (value.sha256 !== digest(value.records)) throw new Error('备份内容校验失败。');
  return value.records;
}
async function collectBackup(readPage, signal) {
  const records = [];
  let bytes = 0;
  for (const kind of kinds) {
    let expected;
    for (let page = 1; ; page++) {
      signal?.throwIfAborted();
      const result = await readPage(kind, page, 100);
      if (!Number.isSafeInteger(result?.total) || result.total < 0 || !Array.isArray(result.memories)) throw new Error('备份分页结果无效。');
      expected ??= result.total;
      if (expected !== result.total) throw new Error('备份过程中记忆数量变化，请停止写入后重试。');
      if (records.length + expected > maxRecords && page === 1) throw new Error('备份超过 10000 条，请缩小范围。');
      if (result.memories.length !== Math.min(100, Math.max(0, expected - (page - 1) * 100))) throw new Error('备份分页不完整。');
      const chunk = result.memories.map((item) => ({ kind, memoryId: item.memoryId, text: item.text }));
      bytes += Buffer.byteLength(JSON.stringify(chunk));
      if (bytes > maxBytes) throw new Error('备份超过 10 MiB，请缩小范围。');
      records.push(...chunk);
      if (page * 100 >= expected) break;
    }
  }
  validateRecords(records);
  return records;
}
async function restoreBackup(records, write, { start = 0, limit = 10, signal } = {}) {
  validateRecords(records);
  if (!Number.isSafeInteger(start) || start < 0 || start > records.length || !Number.isInteger(limit) || limit < 1 || limit > 10) {
    throw new Error('恢复游标或批量大小无效。');
  }
  let completed = start;
  let stored = 0;
  for (; completed < Math.min(records.length, start + limit); completed++) {
    signal?.throwIfAborted();
    const record = records[completed];
    if (record.text.length > 4000) return { completed, stored, total: records.length, blocked: 'record_exceeds_write_limit', memoryId: record.memoryId };
    try { stored += await write(record.text); }
    catch { return { completed, stored, total: records.length, uncertainIndex: completed, retryRequiresReadback: true }; }
  }
  return { completed, stored, total: records.length, done: completed === records.length };
}
module.exports = { encodeBackup, decodeBackup, collectBackup, restoreBackup };
