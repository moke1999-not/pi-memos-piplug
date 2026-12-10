const { explicitRemoteHost, fetchConnection, hubConnection, memoryConnection } = require('./remote.cjs');
const { runHub } = require('./hub.cjs');

const actions = ['status', 'list', 'search', 'remember', 'feedback', 'pull', 'delete', 'create_cube', 'scheduler_status', 'mixed_search'];
const hubActions = ['status', 'list', 'get', 'pull', 'preview_publish', 'publish', 'unpublish', 'admin_snapshot', 'admin_review', 'admin_approve', 'admin_reject', 'admin_remove', 'memory_preview', 'memory_publish', 'memory_unpublish'];
const routes = { list: '/product/get_memory', search: '/product/search', remember: '/product/add', feedback: '/product/feedback' };
const kinds = new Map([['text', 'text_mem'], ['preference', 'pref_mem']]);
const idPattern = /^[A-Za-z0-9_:-]{1,180}$/;
const maxPageSize = 50;
const maxText = 4000;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = (value) => typeof value === 'string' && idPattern.test(value);
const validText = (value) => typeof value === 'string' && value.length <= maxText && !!value.trim() &&
  !value.includes('\0') && value.isWellFormed();

function validScopeId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 180 && value.trim() === value &&
    !/[\u0000-\u001f\u007f]/.test(value) && value.isWellFormed();
}

function requireCredentialFree(value, target) {
  const token = target.authorization.replace(/^Bearer /, '');
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const shortToken = token.length < 8 ? new RegExp('(?:^|[^A-Za-z0-9_-])' + escaped + '(?:$|[^A-Za-z0-9_-])') : null;
  const containsToken = (entry) => {
    if (typeof entry === 'string') return shortToken ? shortToken.test(entry) : entry.includes(token);
    return entry !== null && typeof entry === 'object' && Object.values(entry).some(containsToken);
  };
  if (token && containsToken(value)) throw new Error('操作数据包含连接令牌，已停止处理。');
  return value;
}

async function request(host, target, path, signal, payload) {
  let response;
  try { response = await fetchConnection(host, target, path, { payload, signal }); }
  catch (error) {
    signal?.throwIfAborted();
    if (['CONNECTION_CHANGED', 'REDIRECT_DISALLOWED', 'REDIRECT_UNSUPPORTED', 'REMOTE_DISABLED'].includes(error?.code)) throw error;
    throw new Error('远程 MemOS 请求未获确认，请检查连接状态。写入结果不明时请先核对远程记忆。');
  }
  if (response.status < 200 || response.status >= 300) {
    throw Object.assign(new Error(`远程 MemOS 请求失败（HTTP ${response.status}）。`), { httpStatus: response.status });
  }
  let body;
  try { body = JSON.parse(response.bodyText); }
  catch { throw new Error('远程 MemOS 响应格式无效。'); }
  if (!isObject(body)) throw new Error('远程 MemOS 响应格式无效。');
  if (payload === undefined) return body;
  if (body.code !== 200) throw new Error('远程 MemOS 未确认操作成功。');
  return body.data;
}

function checkScope(record, { userId, cubeId }) {
  if ((record.cube_id != null && record.cube_id !== cubeId) ||
      (record.user_name != null && record.user_name !== cubeId) ||
      (record.user_id != null && record.user_id !== userId)) throw new Error('远程 MemOS 返回的用户或 Cube 与选定范围不符。');
}

function readRows(data, scope, kind, limit, page) {
  const buckets = data?.[kinds.get(kind)];
  const paginated = page !== undefined;
  if (!Array.isArray(buckets) || buckets.length > 1 || (paginated && buckets.length !== 1)) {
    throw new Error('远程 MemOS 记忆列表格式无效。');
  }
  if (buckets.length === 0) return { memories: [] };
  const bucket = buckets[0];
  if (!isObject(bucket) || !Array.isArray(bucket.memories) || bucket.memories.length > limit) {
    throw new Error('远程 MemOS 记忆列表格式无效或超过请求上限。');
  }
  if (bucket.cube_id !== scope.cubeId) throw new Error('远程 MemOS 返回的 Cube 与选定范围不符。');
  checkScope(bucket, scope);
  const total = bucket.total_nodes;
  if (paginated && (!Number.isSafeInteger(total) || total < 0 ||
      bucket.memories.length !== Math.min(limit, Math.max(0, total - (page - 1) * limit)))) {
    throw new Error('远程 MemOS 返回的记忆数量与所请求的分页不符。');
  }
  const ids = new Set();
  const memories = bucket.memories.map((record) => {
    if (!isObject(record) || !validText(record.memory) || (record.metadata != null && !isObject(record.metadata))) {
      throw new Error('远程 MemOS 返回的记忆正文或元数据无效。');
    }
    checkScope(record, scope);
    if (record.metadata) checkScope(record.metadata, scope);
    const memoryId = record.id ?? record.memory_id;
    if (!validId(memoryId) || ids.has(memoryId) || (record.id != null && record.memory_id != null && record.id !== record.memory_id)) {
      throw new Error('远程 MemOS 返回的记忆 ID 无效或重复。');
    }
    ids.add(memoryId);
    return { memoryId, text: record.memory, kind };
  });
  return { memories, total };
}

async function readStored(host, target, scope, signal, { page, limit, includePreference, filter }) {
  const data = await request(host, target, routes.list, signal, {
    user_id: scope.userId, mem_cube_id: scope.cubeId, page, page_size: limit,
    include_preference: includePreference, include_tool_memory: false, include_skill_memory: false,
    ...(filter ? { filter } : {}),
  });
  const text = readRows(data, scope, 'text', limit, page);
  const preference = includePreference ? readRows(data, scope, 'preference', limit, page) : undefined;
  return { text, preference };
}

const mixedBuckets = { text: 'text_mem', preference: 'pref_mem', tool: 'tool_mem', skill: 'skill_mem' };

function mixedRows(data, { userId, cubes, limit, searchMode }) {
  const collections = {};
  for (const [kind, key] of Object.entries(mixedBuckets)) {
    const buckets = data?.[key];
    if (!Array.isArray(buckets) || buckets.length > cubes.length) throw new Error('远程 MemOS 未返回完整的分类检索结果。');
    const seen = new Set();
    const records = [];
    for (const bucket of buckets) {
      const id = bucket?.cube_id;
      if (!cubes.includes(id) || seen.has(id) || !Array.isArray(bucket.memories) || bucket.memories.length > limit * 3) {
        throw new Error('原生检索返回的 Cube 或结果数量无效。');
      }
      seen.add(id);
      const scope = { userId, cubeId: id };
      checkScope(bucket, scope);
      const ids = new Set();
      for (const item of bucket.memories) {
        if (!validId(item?.id) || ids.has(item.id) || !validText(item.memory) ||
            (item.metadata != null && !isObject(item.metadata))) {
          throw new Error('原生检索返回的条目无效或重复。');
        }
        ids.add(item.id);
        checkScope(item, scope);
        if (item.metadata) checkScope(item.metadata, scope);
        const type = item.metadata?.memory_type;
        const relativity = item.metadata?.relativity;
        records.push({ cubeId: id, id: item.id, text: item.memory, searchMode,
          memoryType: validId(type) ? type : null, relativity: Number.isFinite(relativity) ? relativity : null });
      }
    }
    collections[kind] = records;
  }
  return collections;
}

async function executeRemote(pi, args, { userId, cubeId, signal, expectedRemoteRevision, beforeSupplement } = {}) {
  const { action, kind = 'text', page = 1, limit = 10, text, memoryId } = args ?? {};
  if (!actions.includes(action)) throw new Error('不支持的远程 MemOS 操作。');
  signal?.throwIfAborted();
  const host = explicitRemoteHost(pi, 'memory', expectedRemoteRevision);
  const target = await memoryConnection(host);
  if (!validScopeId(userId)) throw new Error('请选择有效的远程用户 ID。');
  requireCredentialFree(userId, target);
  if (action === 'scheduler_status') {
    if (memoryId && !validId(memoryId)) throw new Error('请输入有效的远程任务 ID。');
    if (memoryId) requireCredentialFree(memoryId, target);
    const query = new URLSearchParams({ user_id: userId, ...(memoryId ? { task_id: memoryId } : {}) });
    const status = await request(host, target, '/product/scheduler/status?' + query, signal);
    if (status.code !== 200 || !Array.isArray(status.data) || status.data.length > 10000 ||
        status.data.some(row => !validId(row?.task_id) || (memoryId && row.task_id !== memoryId) ||
          !['in_progress', 'completed', 'waiting', 'failed', 'cancelled'].includes(row.status))) {
      throw new Error('远程调度器返回的任务状态无效。');
    }
    const queueQuery = new URLSearchParams({ user_id: userId });
    let queue, queueUnavailable;
    try {
      queue = await request(host, target, '/product/scheduler/task_queue_status?' + queueQuery, signal);
    } catch (error) {
      if (![404, 503].includes(error.httpStatus)) throw error;
      queueUnavailable = { httpStatus: error.httpStatus };
    }
    if (queue && (queue.code !== 200 || queue.data?.user_id !== userId ||
        ![queue.data.pending_tasks_count, queue.data.remaining_tasks_count].every(value => Number.isSafeInteger(value) && value >= 0))) {
      throw new Error('远程调度器返回的队列与选定用户不符。');
    }
    await memoryConnection(host);
    signal?.throwIfAborted();
    return requireCredentialFree({ endpoint: target.endpoint, userId, total: status.data.length,
      tasks: status.data.slice(0, 100).map(row => ({ id: row.task_id, status: row.status })),
      pending: queue?.data.pending_tasks_count ?? null, queued: queue?.data.remaining_tasks_count ?? null,
      ...(queueUnavailable && { queueUnavailable }) }, target);
  }
  if (action === 'mixed_search') {
    const cubes = typeof cubeId === 'string' ? cubeId.split(/[,，]/).map(id => id.trim()) : [];
    if (cubes.length < 1 || cubes.length > 8 || !cubes.every(validScopeId) || new Set(cubes).size !== cubes.length) {
      throw new Error('请选择 1 至 8 个不同的 Cube ID，以逗号分隔。');
    }
    if (!validText(text) || !Number.isInteger(limit) || limit < 1 || limit > maxPageSize) throw new Error('查询或结果数量无效。');
    requireCredentialFree([text, cubes], target);
    const payload = {
      user_id: userId, readable_cube_ids: cubes, query: text, mode: 'mixture', dedup: 'mmr', top_k: limit,
      include_preference: true, pref_top_k: limit, search_tool_memory: true, tool_mem_top_k: limit,
      include_skill_memory: true, skill_mem_top_k: limit, internet_search: false,
    };
    const data = await request(host, target, routes.search, signal, payload);
    const collections = requireCredentialFree(mixedRows(data, { userId, cubes, limit, searchMode: 'mixture' }), target);
    const missing = Object.keys(mixedBuckets).filter(kind => collections[kind].length === 0);
    let supplement;
    if (missing.length) {
      // The Redis-backed mixture path in MemoryOS 2.0.36 omits some requested categories.
      await beforeSupplement?.();
      supplement = { categories: missing };
      try {
        const fast = await request(host, target, routes.search, signal, {
          ...payload, mode: 'fast', include_preference: missing.includes('preference'),
          search_tool_memory: missing.includes('tool'), include_skill_memory: missing.includes('skill'),
        });
        const extra = requireCredentialFree(mixedRows(fast, { userId, cubes, limit, searchMode: 'fast' }), target);
        for (const kind of missing) collections[kind] = extra[kind];
      } catch (error) {
        if (![502, 503, 504].includes(error.httpStatus)) throw error;
        supplement.httpStatus = error.httpStatus;
      }
    }
    await memoryConnection(host);
    signal?.throwIfAborted();
    return requireCredentialFree({ endpoint: target.endpoint, userId, cubeIds: cubes, mode: 'mixture', collections,
      ...(supplement && { supplement }) }, target);
  }
  if (!validScopeId(cubeId)) throw new Error('请选择有效的远程 Cube ID。');
  const scope = { userId, cubeId };
  const base = requireCredentialFree({ endpoint: target.endpoint, cubeId }, target);
  const read = options => readStored(host, target, scope, signal, options);
  if (action === 'create_cube') {
    const name = typeof text === 'string' ? text.trim() : '';
    if (!validScopeId(name)) throw new Error('请输入 1 至 180 字符的 Cube 名称。');
    requireCredentialFree(name, target);
    const result = await request(host, target, '/product/create_cube', signal, { cube_id: cubeId, cube_name: name, owner_id: userId });
    if (result?.cube_id !== cubeId || result.owner_id !== userId || result.cube_name !== name) {
      throw new Error('远程 Cube 创建结果未通过校验，请先核对远程状态。');
    }
    await memoryConnection(host);
    signal?.throwIfAborted();
    return requireCredentialFree({ ...base, name, ownerId: userId, created: true }, target);
  }

  if (action === 'status') {
    const api = await request(host, target, '/openapi.json', signal);
    if (typeof api.openapi !== 'string' || !/^3\.\d+\.\d+$/.test(api.openapi) ||
        !Object.values(routes).every((path) => isObject(api.paths?.[path]?.post))) throw new Error('远程服务缺少受支持的 MemOS REST 接口。');
    await read({ page: 1, limit: 1, includePreference: false });
    await memoryConnection(host);
    signal?.throwIfAborted();
    return { endpoint: target.endpoint, status: 'ready', authenticated: true, readOnly: true,
      api: { status: 'ready' }, memoryRead: { status: 'ready' } };
  }
  if (['list', 'pull', 'search'].includes(action)) {
    if (!Number.isInteger(limit) || limit < 1 || limit > maxPageSize) throw new Error('结果数量必须是 1 至 50 的整数。');
    if (!kinds.has(kind)) throw new Error('请选择普通记忆或偏好。');
    const includePreference = kind === 'preference';
    if (action === 'search') {
      if (!validText(text)) throw new Error('请输入 1 至 4000 字符的有效文本。');
      requireCredentialFree(text, target);
      const data = await request(host, target, routes.search, signal, {
        user_id: userId, readable_cube_ids: [cubeId], query: text, top_k: limit, pref_top_k: limit,
        dedup: 'no', include_preference: includePreference, search_tool_memory: false, include_skill_memory: false,
      });
      const standard = readRows(data, scope, 'text', limit);
      const { memories } = includePreference ? readRows(data, scope, 'preference', limit) : standard;
      await memoryConnection(host);
      signal?.throwIfAborted();
      return requireCredentialFree({ ...base, kind, limit, memories }, target);
    }
    if (!Number.isSafeInteger(page) || page < 1 || page > Math.floor(Number.MAX_SAFE_INTEGER / limit)) {
      throw new Error('远程记忆页码无效。');
    }
    const { [kind]: { memories, total } } = await read({ page, limit, includePreference });
    const nextPage = page * limit < total ? page + 1 : null;
    await memoryConnection(host);
    signal?.throwIfAborted();
    return requireCredentialFree({ ...base, kind, page, limit, total, nextPage, memories }, target);
  }

  if (action !== 'delete') {
    if (!validText(text)) throw new Error('请输入 1 至 4000 字符的有效文本。');
    requireCredentialFree(text, target);
  }
  const writeScope = { user_id: userId, writable_cube_ids: [cubeId], async_mode: 'sync' };
  if (action === 'remember') {
    const data = await request(host, target, routes.remember, signal, {
      ...writeScope, messages: [{ role: 'user', content: text }], chat_history: [],
    });
    if (!Array.isArray(data) || !data.every((row) => isObject(row) && row.cube_id === cubeId && validId(row.memory_id))) {
      throw new Error('远程 MemOS 写入结果无效，请先检查远程记忆。');
    }
    for (const row of data) checkScope(row, scope);
    const memoryIds = [...new Set(data.map((row) => row.memory_id))];
    if (memoryIds.length !== data.length) throw new Error('远程 MemOS 写入结果包含重复 ID，请先检查远程记忆。');
    return requireCredentialFree({ ...base, stored: memoryIds.length, memoryIds,
      ...(memoryIds.length === 1 ? { memoryId: memoryIds[0] } : {}) }, target);
  }

  if (!validId(memoryId)) throw new Error('请输入有效的远程记忆 ID。');
  requireCredentialFree(memoryId, target);
  const filter = { and: [{ id: memoryId }, { user_name: cubeId }] };
  const { text: foundText, preference } = await read({ page: 1, limit: 1, includePreference: true, filter });
  const originals = [...foundText.memories, ...preference.memories];
  if (foundText.total + preference.total !== 1 || originals.length !== 1 || originals[0].memoryId !== memoryId) {
    throw new Error('远程 MemOS 返回的记忆与指定 ID 不符。');
  }
  const original = requireCredentialFree(originals[0], target);
  if (action === 'delete') {
    const data = await request(host, target, '/product/delete_memory', signal, {
      user_id: userId, writable_cube_ids: [cubeId], memory_ids: [memoryId], filter,
    });
    if (data?.status !== 'success') throw new Error('远程 MemOS 未确认删除，请先读取记录状态。');
    const after = await read({ page: 1, limit: 1, includePreference: true, filter });
    if (after.text.total + after.preference.total !== 0) throw new Error('远程 MemOS 删除未通过回读验证。');
    return { ...base, memoryId, deleted: true };
  }
  const data = await request(host, target, routes.feedback, signal, {
    ...writeScope, retrieved_memory_ids: [memoryId], history: [{ role: 'assistant', content: original.text }],
    feedback_content: text, corrected_answer: false,
  });
  const record = Array.isArray(data) && data.length === 1 && data[0]?.record;
  if (!isObject(record) || !Array.isArray(record.add) || !Array.isArray(record.update)) {
    throw new Error('远程 MemOS 纠正结果无效，请先检查远程记忆。');
  }
  checkScope(data[0], scope);
  checkScope(record, scope);
  for (const changes of [record.add, record.update]) {
    for (const change of changes) if (isObject(change)) checkScope(change, scope);
  }
  return { ...base, memoryId, accepted: true, added: record.add.length, updated: record.update.length };
}

async function executeHub(pi, args, { signal, local, adminContext, expectedRemoteRevision } = {}) {
  if (!hubActions.includes(args?.action)) throw new Error('不支持的 Hub 操作。');
  signal?.throwIfAborted();
  if (!['status', 'list'].includes(args.action) && !args.action.startsWith('admin_') && typeof local !== 'function') throw new Error('Hub 操作需要明确的本地技能范围。');
  const host = explicitRemoteHost(pi, 'hub', expectedRemoteRevision);
  const target = await hubConnection(host);
  requireCredentialFree(target.endpoint, target);
  const result = await runHub(host, args, { signal, adminContext, checkContent: value => requireCredentialFree(value, target), local: async (action, input) => {
    if (action === 'import_hub') {
      await hubConnection(host);
      signal?.throwIfAborted();
      requireCredentialFree(input, target);
    }
    return local(action, input);
  } });
  if (!['pull', 'publish', 'unpublish', 'memory_publish', 'memory_unpublish'].includes(args.action)) {
    await hubConnection(host);
    signal?.throwIfAborted();
  }
  return requireCredentialFree(result, target);
}

module.exports = { executeRemote, executeHub };
