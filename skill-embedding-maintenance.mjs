import { createHash, randomUUID } from 'node:crypto';

const scopePattern = /^[a-f0-9]{64}$/;
const publicJob = job => ({ id: job.id, scope: job.scope, mode: job.mode, status: job.status, progress: job.progress,
  processed: job.processed, updated: job.updated, failed: job.failed, offset: job.offset, remaining: job.remaining,
  stats: job.stats, cancelRequested: job.cancelRequested, createdAt: job.createdAt, updatedAt: job.updatedAt,
  error: job.status === 'failed' ? '嵌入维护失败；检查技能引擎日志与服务配置。' : undefined });

export function createSkillEmbeddingMaintenance({ getCore, getEmbedding, batchSize = 32, now = Date.now }) {
  const jobs = new Map(), active = new Map(), starting = new Set(), running = new Set();
  const requireScope = scope => { if (typeof scope !== 'string' || !scopePattern.test(scope)) throw Object.assign(new Error('Invalid scope'), { status: 400 }); };
  const inspect = async scope => {
    requireScope(scope);
    const [core, config] = await Promise.all([getCore(scope), getEmbedding(scope)]);
    const model = config && typeof config === 'object'
      ? { provider: typeof config.provider === 'string' ? config.provider : 'unknown', model: typeof config.model === 'string' ? config.model : '', endpoint: typeof config.endpoint === 'string' ? config.endpoint : '', apiKeyConfigured: Boolean(config.apiKey) }
      : { provider: 'unavailable', model: '', endpoint: '', apiKeyConfigured: false };
    const revision = createHash('sha256').update(JSON.stringify(config ?? null)).digest('hex');
    if (!core) return { stats: null, model, revision, initialized: false, available: false };
    const stats = await core.embeddingMaintenanceStats();
    return { stats, model, revision, initialized: true, available: stats.available === true && model.provider !== 'unavailable' };
  };
  const status = (scope, id) => {
    requireScope(scope);
    const job = id === undefined ? jobs.get(active.get(scope)) ?? [...jobs.values()].reverse().find(item => item.scope === scope) : jobs.get(id);
    if (!job && id === undefined) return null;
    if (!job || job.scope !== scope) throw Object.assign(new Error('Embedding maintenance job not found'), { status: 404 });
    return publicJob(job);
  };
  async function start(scope, { mode, confirmed, expectedRevision } = {}) {
    requireScope(scope);
    if (confirmed !== true || !['repair', 'rebuild'].includes(mode) || !/^[a-f0-9]{64}$/.test(expectedRevision ?? '')) throw Object.assign(new Error('Explicit confirmation, mode and configuration revision required'), { status: 400 });
    if (active.has(scope) || starting.has(scope)) throw Object.assign(new Error('Embedding maintenance already running for this scope'), { status: 409 });
    let job;
    starting.add(scope);
    try {
      const current = await inspect(scope);
      if (current.revision !== expectedRevision) throw Object.assign(new Error('Embedding configuration changed; refresh and confirm again'), { status: 409 });
      if (!current.initialized) throw Object.assign(new Error('该技能范围尚未初始化；不会为维护任务自动创建数据库。'), { status: 409 });
      if (!current.available) throw Object.assign(new Error('Embedding provider is not configured'), { status: 409 });
      if (mode === 'repair' && current.stats.needsRepair > 500) throw Object.assign(new Error('Upstream repair accepts at most 500 rows and has no offset; no vectors were sent. Use full rebuild or reduce the scope.'), { status: 409 });
      job = { id: randomUUID(), scope, mode, status: 'queued', progress: '等待技能嵌入维护', processed: 0, updated: 0, failed: 0,
        offset: 0, totalSlots: mode === 'rebuild' ? current.stats.totalSlots : 0, remaining: mode === 'repair' ? current.stats.needsRepair : current.stats.totalSlots, stats: current.stats,
        cancelRequested: false, createdAt: now(), updatedAt: now() };
      jobs.set(job.id, job); active.set(scope, job.id);
    } finally { starting.delete(scope); }
    const run = execute(job, expectedRevision);
    running.add(run); void run.finally(() => running.delete(run));
    return publicJob(job);
  }
  async function execute(job, revision) {
    try {
      job.status = 'running';
      const current = await inspect(job.scope);
      if (current.revision !== revision) throw new Error('Embedding configuration changed');
      job.stats = current.stats;
      if (job.mode === 'repair' && current.stats.needsRepair) {
        if (job.cancelRequested) { job.status = 'cancelled'; return; }
        const result = await (await getCore(job.scope)).rebuildEmbeddings({ mode: 'repair', limit: 500 });
        job.processed = result.processed; job.updated = result.updated; job.failed = result.failed; job.stats = result.statsAfter;
        job.remaining = result.statsAfter.needsRepair; job.updatedAt = now();
        if (result.error || result.failed || job.remaining > 0) throw new Error('Upstream repair incomplete');
      } else if (job.mode === 'rebuild') {
        while (!job.cancelRequested && job.offset < job.totalSlots) {
          const beforeBatch = await inspect(job.scope);
          if (beforeBatch.revision !== revision) throw new Error('Embedding configuration changed');
          const result = await (await getCore(job.scope)).rebuildEmbeddings({ mode: 'rebuild', limit: batchSize, offset: job.offset });
          job.processed += result.processed; job.updated += result.updated; job.failed += result.failed; job.offset = result.nextOffset;
          job.remaining = Math.max(0, job.totalSlots - job.offset); job.updatedAt = now();
          if (result.error || result.failed || (!result.processed && !result.done)) throw new Error('Upstream rebuild incomplete');
          if (result.done && job.remaining > 0) throw new Error('Upstream rebuild ended before the startup snapshot was complete');
        }
      }
      job.status = job.cancelRequested ? 'cancelled' : job.failed || job.remaining > 0 ? 'failed' : 'succeeded';
      job.progress = job.cancelRequested ? '已停止；当前嵌入批次已结束，已完成增量保留' : job.status === 'failed'
        ? `未完成 · 剩余 ${job.remaining} · 失败 ${job.failed}` : `已完成 · 更新 ${job.updated} · 失败 ${job.failed}`;
      job.stats = (await inspect(job.scope)).stats;
    } catch {
      job.status = 'failed'; job.progress = job.mode === 'repair' && job.remaining > 0
        ? `上游 repair 无 offset，仍有 ${job.remaining} 项未处理；不会自动重复` : '维护失败；未自动重试，已写入的有效增量保留';
    } finally {
      job.updatedAt = now();
      if (active.get(job.scope) === job.id) active.delete(job.scope);
      while (jobs.size > 100) jobs.delete(jobs.keys().next().value);
    }
  }
  function cancel(scope, id) {
    requireScope(scope);
    const job = jobs.get(id);
    if (!job || job.scope !== scope) throw Object.assign(new Error('Embedding maintenance job not found'), { status: 404 });
    if (job.status === 'running' || job.status === 'queued') { job.cancelRequested = true; job.progress = '停止请求已记录；等待当前嵌入批次结束'; job.updatedAt = now(); }
    return publicJob(job);
  }
  return { inspect, start, status, cancel, async close() {
    for (const job of jobs.values()) if (['queued', 'running'].includes(job.status)) job.cancelRequested = true;
    await Promise.allSettled([...running]);
  } };
}
