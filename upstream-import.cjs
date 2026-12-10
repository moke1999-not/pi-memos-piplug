const { createHash } = require('node:crypto');
const collections = ['traces', 'policies', 'worldModels', 'skills'];
const maxRecords = 10000;
const maxBytes = 10 * 1024 * 1024;
function digest(value) { return createHash('sha256').update(value).digest('hex'); }
function ownerOf(row) {
  const agent = row.ownerAgentKind ?? '';
  const profile = row.ownerProfileId ?? '';
  const workspace = row.ownerWorkspaceId ?? '';
  if ([agent, profile, workspace].some(value => typeof value !== 'string' || value.length > 240 || /[\u0000-\u001f]/.test(value))) {
    throw new Error('上游导出包含无效的来源 profile。');
  }
  return { agent, profile, workspace };
}
function parseUpstream(content) {
  if (typeof content !== 'string' || content.length > maxBytes || Buffer.byteLength(content) > maxBytes) throw new Error('请选择不超过 10 MiB 的 JSON 备份。');
  let bundle;
  try { bundle = JSON.parse(content); } catch { throw new Error('备份必须是有效的 JSON。'); }
  if (bundle?.format) return null;
  if (bundle?.version !== 1 || !Number.isSafeInteger(bundle.exportedAt) || bundle.exportedAt < 0 ||
      !collections.every(key => Array.isArray(bundle[key]))) throw new Error('文件不是受支持的上游 MemOS v1 导出。');
  if (collections.reduce((count, key) => count + bundle[key].length, 0) > maxRecords) throw new Error('上游导出超过 10000 条，请拆分文件。');
  const owners = new Map();
  for (const key of collections) {
    for (const row of bundle[key]) {
      if (!row || typeof row !== 'object' || typeof row.id !== 'string' || !row.id.length || row.id.length > 180) throw new Error('上游导出含无效记录。');
      const owner = ownerOf(row);
      const id = digest(JSON.stringify(owner));
      if (!owners.has(id)) owners.set(id, { ...owner, id, count: 0 });
      owners.get(id).count++;
    }
  }
  return { bundle, owners };
}
function upstreamOwners(content) {
  const parsed = parseUpstream(content);
  return parsed ? [...parsed.owners.values()].slice(0, 100) : null;
}
function rowText(parts) {
  if (parts.some(item => item != null && (typeof item !== 'string' || !item.isWellFormed() || item.includes('\0')))) throw new Error('上游记录正文无效。');
  return parts.filter(item => item?.trim()).join('\n\n');
}
function selectedRows(content, ownerId, cubeId) {
  const parsed = parseUpstream(content);
  if (!parsed?.owners.has(ownerId)) throw new Error('请选择有效的上游来源 profile。');
  const records = [];
  const seen = new Set();
  for (const key of collections) {
    for (const row of parsed.bundle[key]) {
      if (digest(JSON.stringify(ownerOf(row))) !== ownerId) continue;
      const destination = [ownerId, cubeId, key, row.id];
      const dedup = JSON.stringify(destination);
      if (seen.has(dedup)) throw new Error('所选 profile 包含重复记录 ID。');
      seen.add(dedup);
      const createdAt = key === 'traces' ? row.ts : row.createdAt;
      if (!Number.isSafeInteger(createdAt) || createdAt < 0) throw new Error('上游记录时间无效。');
      const deletedAt = row.status === 'archived' ? row.updatedAt ?? createdAt : null;
      const kind = key === 'skills' ? 'skill' : key === 'policies' ? row.experienceType === 'preference' ? 'preference' : 'tool' : 'text';
      const fields = { traces: ['summary', 'userText', 'agentText', 'reflection'], policies: ['title', 'trigger', 'procedure', 'verification', 'boundary'],
        worldModels: ['title', 'body'], skills: ['name', 'invocationGuide'] }[key];
      const text = rowText(fields.map(field => row[field]));
      if (!text) continue;
      for (let start = 0; start < text.length;) {
        let end = Math.min(start + 4000, text.length);
        if (!text.slice(start, end).isWellFormed()) end--;
        const fragment = text.slice(start, end);
        if (fragment.trim()) records.push({ memoryId: 'upstream-' + digest(JSON.stringify([...destination, start])), kind,
          text: fragment, sourceId: null, createdAt, deletedAt });
        if (records.length > maxRecords) throw new Error('分片后超过 10000 条，请拆分文件。');
        start = end;
      }
    }
  }
  return records;
}
module.exports = { upstreamOwners, selectedRows };
