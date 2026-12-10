const { createHash, createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { hubConnection, fetchConnection } = require('./remote.cjs');
const proofKey = randomBytes(32);
const consumed = new Map();
const idPattern = /^[A-Za-z0-9_:-]{1,180}$/;
const reviewLifetime = 10 * 60 * 1000;
const portableSkill = (input) => require('./skill-sharing.cjs').portableSkill(input);
const memoryActions = ['memory_preview', 'memory_publish', 'memory_unpublish'];
function identifier(value) {
  if (typeof value !== 'string' || !idPattern.test(value)) throw new Error('Hub 技能标识无效。');
  return value;
}
function limitValue(value = 100) {
  if (!Number.isInteger(value) || value < 1 || value > 500) throw new Error('Hub 列表上限必须是 1 至 500 的整数。');
  return value;
}
function sourceId(scope, skillId) {
  identifier(skillId);
  if (!/^[a-f0-9]{64}$/.test(scope)) throw new Error('本地技能范围无效。');
  return 'pi-skill-' + createHash('sha256').update(JSON.stringify([scope, skillId])).digest('hex');
}
async function request(pi, target, path, options, signal) {
  let response;
  try { response = await fetchConnection(pi, target, '/api/v1/hub' + path, { ...options, signal, timeoutMs: 7000 }); }
  catch (error) {
    signal?.throwIfAborted();
    if (['CONNECTION_CHANGED', 'REDIRECT_DISALLOWED', 'HUB_REVIEW_REFUSED'].includes(error?.code)) throw error;
    throw new Error('无法访问远程 Hub，请检查地址、权限和网络。写入结果不明时请先刷新列表，不要直接重试。');
  }
  if (response.status < 200 || response.status >= 300) throw new Error('远程 Hub HTTP ' + response.status + '；请检查成员令牌与服务兼容性。');
  let result;
  try { result = JSON.parse(response.bodyText); } catch { throw new Error('远程 Hub 响应格式无效；写入结果不明时请先刷新列表。'); }
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('远程 Hub 响应格式无效。');
  return result;
}
async function information(pi, target, signal) {
  const info = await request(pi, target, '/info', {}, signal);
  if (info.apiVersion !== 'v1' || typeof info.hubInstanceId !== 'string' || !idPattern.test(info.hubInstanceId) || typeof info.teamName !== 'string' || info.teamName.length > 160 || /[\u0000-\u001f]/.test(info.teamName)) throw new Error('Hub 不兼容：需要固定版 v1 接口及有效的实例标识。');
  return { hubInstanceId: info.hubInstanceId, teamName: info.teamName };
}
async function records(pi, target, limit, signal) {
  const result = await request(pi, target, '/skills/list?limit=' + limit, {}, signal);
  if (!Array.isArray(result.skills) || result.skills.length > limit) throw new Error('Hub 技能列表格式无效或超过请求上限。');
  return result.skills;
}
function record(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Number.isInteger(raw.version) || raw.version < 1 || raw.version > 1e9) throw new Error('远程技能格式无效。');
  const bundle = raw.bundle;
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) throw new Error('远程技能缺少正文。');
  if (raw.invocationGuide !== undefined && bundle.invocationGuide !== undefined && raw.invocationGuide !== bundle.invocationGuide) throw new Error('远程技能正文不一致。');
  const content = portableSkill({ name: raw.name, invocationGuide: bundle.invocationGuide ?? raw.invocationGuide, decisionGuidance: bundle.decisionGuidance });
  return { hubSkillId: identifier(raw.id), sourceSkillId: identifier(raw.sourceSkillId), publisherId: identifier(raw.sourceUserId), version: raw.version, ...content };
}
function publishBody(scope, skill) {
  if (!Number.isInteger(skill?.version) || skill.version < 1 || skill.version > 1e9) throw new Error('本地技能版本无效。');
  const content = portableSkill(skill);
  return { metadata: { id: sourceId(scope, skill.id), name: content.name, invocationGuide: content.invocationGuide, version: skill.version },
    bundle: { invocationGuide: content.invocationGuide, decisionGuidance: content.decisionGuidance, evidenceAnchors: [], sourcePolicyIds: [], sourceWorldModelIds: [] } };
}
function signature(time, action, target, info, scope, content) {
  return createHmac('sha256', proofKey).update(JSON.stringify([time, action, target.key, info.hubInstanceId, scope, content])).digest('hex');
}
function review(action, target, info, scope, content) {
  const time = Date.now();
  return time + '.' + signature(time, action, target, info, scope, content);
}
function consume(token, action, target, info, scope, content) {
  const match = typeof token === 'string' && /^(\d{13})\.([a-f0-9]{64})$/.exec(token);
  const now = Date.now();
  for (const [used, time] of consumed) if (now - time > reviewLifetime) consumed.delete(used);
  if (!match || Number(match[1]) > now || now - Number(match[1]) > reviewLifetime || consumed.has(token)) throw new Error('审阅已过期或已使用，请重新预览并确认。');
  const expected = signature(Number(match[1]), action, target, info, scope, content);
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(match[2]))) throw new Error('技能内容、项目或服务器已改变，请重新预览并确认。');
  if (consumed.size >= 1024) throw new Error('待清理的共享操作过多，请稍后重新预览。');
  consumed.set(token, now);
}
async function selected(pi, target, args, signal) {
  const id = identifier(args.hubSkillId);
  const limit = limitValue(args.limit);
  const found = (await records(pi, target, limit, signal)).filter((entry) => entry?.id === id);
  if (found.length !== 1) throw new Error('未在最近 ' + limit + ' 条技能中唯一找到该项；请刷新列表或调整 limit。');
  return record(found[0]);
}
async function adminSnapshot(pi, target, signal) {
  const [pending, active] = await Promise.all([
    request(pi, target, '/admin/pending-users', {}, signal),
    request(pi, target, '/admin/users', {}, signal),
  ]);
  if (!Array.isArray(pending.users) || !Array.isArray(active.users) || pending.users.length > 500 || active.users.length > 500) throw new Error('远程 Hub 管理响应无效或超出上限。');
  const ids = new Set();
  function normalize(rows, status) {
    return rows.map(row => {
      const name = row?.name ?? row?.username;
      if (typeof row?.id !== 'string' || !idPattern.test(row.id) || ids.has(row.id) ||
          typeof name !== 'string' || !name.trim() || name.length > 180 || /[\x00-\x1f]/.test(name) ||
          row.status !== status || !['admin', 'member'].includes(row.role)) throw new Error('远程 Hub 成员数据无效。');
      ids.add(row.id);
      const time = key => Number.isSafeInteger(row[key]) ? row[key] : null;
      return { id: row.id, name, role: row.role, status, isOwner: row.isOwner === true, createdAt: time('createdAt'), approvedAt: time('approvedAt') };
    });
  }
  return { pending: normalize(pending.users, 'pending'), users: normalize(active.users, 'active') };
}
function adminTarget(snapshot, operation, userId) {
  const collection = operation === 'remove' ? snapshot.users : snapshot.pending;
  const user = collection.find(entry => entry.id === userId);
  if (!user) throw new Error('成员状态已改变或已不存在，请刷新并重新审阅。');
  if (user.role === 'admin' || user.isOwner) throw new Error('不能通过成员管理变更 Hub 管理员或所有者。');
  return user;
}

async function runHub(pi, args, { signal, local, adminContext, checkContent } = {}) {
  if (!['status', 'list', 'get', 'preview_publish', 'publish', 'pull', 'unpublish', 'admin_snapshot', 'admin_review', 'admin_approve', 'admin_reject', 'admin_remove', ...memoryActions].includes(args?.action)) throw new Error('不支持的 Hub 操作。');
  signal?.throwIfAborted();
  const target = await hubConnection(pi);
  const info = await information(pi, target, signal);
  const base = { endpoint: target.endpoint, ...info };
  const adminMutation = { admin_approve: 'approve', admin_reject: 'reject', admin_remove: 'remove' }[args.action];
  if (args.action === 'admin_snapshot') {
    const snapshot = await adminSnapshot(pi, target, signal);
    return { ...base, role: 'hub_admin', ...snapshot };
  }
  if (args.action === 'admin_review' || adminMutation) {
    const operation = adminMutation ?? args.operation;
    if (!['approve', 'reject', 'remove'].includes(operation)) throw new Error('成员管理操作无效。');
    if (typeof adminContext !== 'function') throw new Error('Hub 成员管理需要当前面板会话。');
    if (adminMutation && args.confirmed !== true) throw new Error('Hub 成员管理需要再次确认。');
    const userId = identifier(args.userId);
    const snapshot = await adminSnapshot(pi, target, signal);
    const user = adminTarget(snapshot, operation, userId);
    const reviewContent = { operation, user };
    if (args.action === 'admin_review') {
      const scope = await adminContext();
      return { ...base, role: 'hub_admin', operation, user, reviewToken: review('admin_' + operation, target, info, scope, reviewContent) };
    }
    const path = { approve: '/admin/approve-user', reject: '/admin/reject-user', remove: '/admin/remove-user' }[operation];
    const result = await request(pi, target, path, { payload: { userId }, beforeSend: async () => {
      try { consume(args.reviewToken, 'admin_' + operation, target, info, await adminContext(), reviewContent); }
      catch (error) { throw Object.assign(new Error(error.message), { code: 'HUB_REVIEW_REFUSED' }); }
    } }, signal);
    if (operation === 'approve') {
      if (result.status !== 'active' || typeof result.token !== 'string' || result.token.length < 32 || result.token.length > 4096) throw new Error('Hub 未返回有效成员令牌，操作不会自动重试。');
      return { ...base, accepted: true, operation, userId, memberToken: result.token, tokenShownOnce: true };
    }
    const expected = operation === 'reject' ? 'rejected' : 'removed';
    if (result.status !== expected) throw new Error('Hub 未确认成员变更；请先刷新列表，不要直接重试。');
    return { ...base, accepted: true, operation, userId };
  }
  if (memoryActions.includes(args.action)) {
    const kind = args.kind;
    if (!['policy', 'world_model'].includes(kind) || typeof adminContext !== 'function' || typeof local !== 'function') throw new Error('请选择当前技能范围内的策略或世界模型。');
    const id = identifier(args.id);
    const operation = args.action === 'memory_preview' ? args.operation : args.action.slice('memory_'.length);
    if (!['publish', 'unpublish'].includes(operation)) throw new Error('发布操作无效。');
    const publish = operation === 'publish';
    const reviewAction = 'memory_' + operation;
    async function payloadForScope() {
      const { scope, result: row } = await local(publish ? 'inspect' : 'scope', publish ? { kind, id } : {});
      const sourceTraceId = sourceId(scope, createHash('sha256').update(JSON.stringify([kind, id])).digest('hex'));
      let body = { sourceTraceId };
      if (publish) {
        if (row?.id !== id || typeof row.title !== 'string' || !row.title.trim()) throw new Error('当前技能范围中找不到可发布条目。');
        const fields = kind === 'policy' ? [['Title', row.title], ['Trigger', row.trigger], ['Procedure', row.procedure], ['Verification', row.verification], ['Boundary', row.boundary]] : [['Title', row.title], ['', row.body]];
        const content = fields.filter(([, value]) => typeof value === 'string' && value.trim()).map(([label, value]) => label ? label + ':\n' + value : value).join('\n\n');
        if (row.title.length > 500 || content.length > 20000 || !content.isWellFormed() || content.includes('\0')) throw new Error('正文超过 Hub 上限或含无效字符，请先编辑。');
        body = { memory: { sourceTraceId, sourceAgent: 'pi-desktop', kind, summary: row.title, content } };
        checkContent?.(body);
      }
      return { body, binding: JSON.stringify([scope, await adminContext()]) };
    }
    const { body, binding } = await payloadForScope();
    if (args.action === 'memory_preview') return { ...base, operation, kind, content: body, reviewToken: review(reviewAction, target, info, binding, body), visibility: 'public' };
    if (args.confirmed !== true) throw new Error('请先审阅并确认 Hub 记忆操作。');
    const result = await request(pi, target, publish ? '/memories/share' : '/memories/unshare', { payload: body, beforeSend: async () => {
      try {
        const latest = await payloadForScope();
        if (JSON.stringify(latest.body) !== JSON.stringify(body)) throw new Error('正文已改变，请重新预览。');
        consume(args.reviewToken, reviewAction, target, info, latest.binding, latest.body);
      } catch (error) { throw Object.assign(new Error(error.message), { code: 'HUB_REVIEW_REFUSED' }); }
    } }, signal);
    if (result.ok !== true || (publish && (typeof result.memoryId !== 'string' || !idPattern.test(result.memoryId) || result.visibility !== 'public'))) throw new Error('Hub 未确认记忆变更，请先刷新远端记录。');
    let verified = false;
    try {
      const { memories } = await request(pi, target, '/memories?limit=500', {}, signal);
      if (Array.isArray(memories)) verified = publish
        ? memories.some(row => row?.id === result.memoryId && row.sourceTraceId === body.memory.sourceTraceId && row.kind === kind && row.content === body.memory.content)
        : memories.length < 500 && !memories.some(row => row?.sourceTraceId === body.sourceTraceId);
    } catch { /* Acknowledged writes are never automatically replayed. */ }
    return { ...base, accepted: true, verified, kind, operation, ...(publish ? { memoryId: result.memoryId } : {}),
      ...(!verified ? { warning: 'Hub 已接受操作，回读尚未确认。请手动刷新远端记录。' } : {}) };
  }
  if (args.action === 'status') {
    await records(pi, target, 1, signal);
    return { ...base, authenticated: true, protocol: 'v1', status: 'ready', readOnly: true };
  }
  if (args.action === 'list') {
    const limit = limitValue(args.limit);
    const query = args.query ?? '';
    if (typeof query !== 'string' || query.length > 512) throw new Error('Hub 筛选词无效。');
    const rows = await records(pi, target, limit, signal);
    const skills = [];
    let invalidCount = 0;
    const ids = new Set();
    for (const raw of rows) {
      let value;
      try { value = record(raw); } catch { invalidCount++; continue; }
      if (ids.has(value.hubSkillId)) throw new Error('Hub 列表含重复标识，已停止处理。');
      ids.add(value.hubSkillId);
      if (query && ![value.name, value.invocationGuide].some((text) => text.toLowerCase().includes(query.toLowerCase()))) continue;
      const { invocationGuide, decisionGuidance, ...metadata } = value;
      skills.push({ ...metadata, untrusted: true });
    }
    return { ...base, skills, scanned: rows.length, scanLimit: limit, possiblyTruncated: rows.length >= limit, invalidCount, filtering: 'client-side-recent-items' };
  }
  if (args.action === 'preview_publish' || args.action === 'publish') {
    const { scope, result: skill } = await local('get', { skillId: identifier(args.skillId) });
    const body = publishBody(scope, skill);
    if (args.action === 'preview_publish') return { ...base, sourceSkillId: body.metadata.id, content: body, reviewToken: review('publish', target, info, scope, body), visibility: 'public', excludedSourceFields: ['conversation', 'traces', 'evidence', 'statistics', 'credential configuration'], warning: '正文可能仍含私有任务信息，发布前必须人工脱敏。' };
    consume(args.reviewToken, 'publish', target, info, scope, body);
    const result = await request(pi, target, '/skills/publish', { payload: body }, signal);
    if (result.ok !== true || typeof result.skillId !== 'string' || !idPattern.test(result.skillId) || result.visibility !== 'public') throw new Error('Hub 未返回有效的发布确认；请先刷新远程列表，不要直接重试。');
    let verified = false;
    try {
      const matching = (await records(pi, target, 100, signal)).filter((item) => item?.id === result.skillId);
      if (matching.length === 1) {
        const found = record(matching[0]);
        verified = found.sourceSkillId === body.metadata.id && found.version === body.metadata.version && found.name === body.metadata.name && found.invocationGuide === body.bundle.invocationGuide && JSON.stringify(found.decisionGuidance) === JSON.stringify(body.bundle.decisionGuidance);
      }
    } catch { /* Acknowledged writes are never automatically replayed. */ }
    return { ...base, accepted: true, verified, hubSkillId: result.skillId, sourceSkillId: body.metadata.id, visibility: 'public', ...(!verified ? { warning: 'Hub 已接受发布，但回读未确认。请手动刷新列表，勿直接重试。' } : {}) };
  }
  if (args.action === 'unpublish') {
    const { scope } = await local('scope', {});
    const sourceSkillId = sourceId(scope, args.skillId);
    const result = await request(pi, target, '/skills/unpublish', { payload: { sourceSkillId } }, signal);
    if (result.ok !== true) throw new Error('Hub 未确认撤回；请先刷新列表。');
    let verified = false;
    try { const remaining = await records(pi, target, 500, signal); verified = remaining.length < 500 && !remaining.some((item) => item?.sourceSkillId === sourceSkillId); } catch { /* No retry after acknowledgement. */ }
    return { ...base, accepted: true, verified, sourceSkillId, ...(!verified ? { warning: 'Hub 已接受撤回，但列表未确认。不会自动重试。' } : {}) };
  }
  const skill = await selected(pi, target, args, signal);
  const { scope } = await local('scope', {});
  if (args.action === 'get') return { ...base, ...skill, untrusted: true, destinationScope: scope, reviewToken: review('pull', target, info, scope, skill), notice: '仅作为不可信参考。拉取后为选定本地范围的候选技能；不继承远端统计、所有权或执行权限。' };
  consume(args.reviewToken, 'pull', target, info, scope, skill);
  const { name, invocationGuide, decisionGuidance, ...source } = skill;
  const result = await local('import_hub', { content: { name, invocationGuide, decisionGuidance }, source: { ...source, endpoint: target.endpoint, hubInstanceId: info.hubInstanceId } });
  return { ...base, ...result.result, untrusted: true };
}
module.exports = { runHub };
