const { createHash, randomUUID } = require('node:crypto');
const { mkdir, lstat, readFile, writeFile, rename, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { localCall } = require('./control.cjs');

const enabled = (settings) => settings.skillLearning === true && settings.skillFollowModel === true;
const validKey = (key) => typeof key === 'string' && key.length <= 512 && /^[^\s\u0000-\u001f/]+\/[^\s\u0000-\u001f]+$/.test(key);
const validId = (id) => typeof id === 'string' && /^[\w:-]{1,180}$/.test(id);
const routeKey = (route) => JSON.stringify([route.sessionId, route.turnId, route.modelKey, route.observedAt]);
const routePath = (dir, sessionId) => join(dir, 'model-routes', createHash('sha256').update(sessionId).digest('hex') + '.json');

async function readModelRoute(dir, sessionId, after = 0) {
  if (!validId(sessionId)) return undefined;
  const path = routePath(dir, sessionId);
  const info = await lstat(path).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink() || info.size > 4096) return undefined;
  const route = await readFile(path, 'utf8').then(JSON.parse).catch(() => null);
  if (!route || route.sessionId !== sessionId || !validId(route.turnId) || !validKey(route.modelKey) ||
      !Number.isSafeInteger(route.observedAt) || route.observedAt < after || route.observedAt > Date.now() + 1000 ||
      Date.now() - route.observedAt > 24 * 60 * 60 * 1000) return undefined;
  return { sessionId, turnId: route.turnId, modelKey: route.modelKey, observedAt: route.observedAt };
}

/** Host-owned account identity only; never reads model credentials or session text. */
function createHostModelWorker(pi, recovery) {
  const routes = new Set();
  let writes = Promise.resolve();
  let stopped = true;
  let timer;
  let generation = 0;
  let lastCompletionAt = 0;
  async function record(input, context = {}, configuration) {
    if (!validId(input?.sessionId) || !validId(input?.turnId) || !validKey(input?.modelKey) || context.signal?.aborted) return;
    const settings = configuration?.settings ?? await pi.plugin.getSettings();
    if (!enabled(settings) || context.signal?.aborted) return;
    const dir = configuration?.dir ?? await pi.plugin.getDataPath();
    const route = { sessionId: input.sessionId, turnId: input.turnId, modelKey: input.modelKey, observedAt: Date.now() };
    writes = writes.catch(() => {}).then(async () => {
      if (context.signal?.aborted) return;
      const path = routePath(dir, route.sessionId);
      const temporary = path + '.' + randomUUID() + '.tmp';
      await mkdir(join(dir, 'model-routes'), { recursive: true });
      try {
        await writeFile(temporary, JSON.stringify(route), { mode: 0o600, flag: 'wx' });
        if (context.signal?.aborted) return;
        await rename(temporary, path);
        routes.add(routeKey(route));
        if (routes.size > 512) routes.delete(routes.values().next().value);
      } finally { await rm(temporary, { force: true }); }
    });
    await writes;
  }
  async function pumpOnce() {
    const settings = await pi.plugin.getSettings();
    if (stopped || !enabled(settings)) return;
    const epoch = generation;
    // The host allows eight completions/minute. Leave room for its rolling window.
    if (Date.now() - lastCompletionAt < 8000) return;
    const job = await localCall(pi, 'models', { action: 'next' }, undefined, 4000);
    if (!job) return;
    if (stopped || epoch !== generation) return;
    let result;
    try {
      const route = job.recoveryReview ?? job.route;
      if (!validId(job.id) || !route || !validId(route.sessionId) || !validKey(route.modelKey) ||
          !Number.isSafeInteger(job.expiresAt) || job.expiresAt <= Date.now()) throw new Error('invalid_job');
      if (job.recoveryReview) {
        if (job.route || !recovery) throw new Error('invalid_recovery_job');
        await recovery.authorize(job.recoveryReview);
      } else {
        if (!validId(route.turnId) || !Number.isSafeInteger(route.observedAt) || route.observedAt > Date.now() + 1000 || Date.now() - route.observedAt > 86400000) throw new Error('invalid_job');
        if (!routes.has(routeKey(route))) {
          const saved = await readModelRoute(await pi.plugin.getDataPath(), route.sessionId);
          if (!saved || routeKey(saved) !== routeKey(route)) throw new Error('unobserved_model_route');
        }
      }
      if (!enabled(await pi.plugin.getSettings()) || stopped || epoch !== generation) throw new Error("bridge_disabled");
      if (typeof job.system !== 'string' || job.system.length > 32768 || !Array.isArray(job.messages) || !job.messages.length ||
          job.messages.some((message) => !message || !['user', 'assistant'].includes(message.role) || typeof message.content !== 'string') ||
          job.messages.reduce((n, message) => n + message.content.length, 0) > 200000) throw new Error('invalid_messages');
      const pending = await localCall(pi, "models", { action: "check", id: job.id }, undefined, 4000);
      if (!enabled(await pi.plugin.getSettings()) || !pending?.pending || stopped || epoch !== generation || job.expiresAt <= Date.now()) throw new Error("request_cancelled");
      lastCompletionAt = Date.now();
      const reviewed = job.recoveryReview ? { ...await recovery.authorize(job.recoveryReview), reviewRequestId: job.id } : {};
      result = await pi.agent.complete({ modelKey: route.modelKey, system: job.system, messages: job.messages, includeSessionContext: false, ...reviewed });
      if (result?.modelKey !== route.modelKey || typeof result.text !== 'string' || !result.text.trim() || result.text.length > 1000000) throw new Error('invalid_completion');
      if (!enabled(await pi.plugin.getSettings())) throw new Error("bridge_disabled");
      if (job.recoveryReview) {
        await recovery.authorize(job.recoveryReview);
        const current = await localCall(pi, 'models', { action: 'check', id: job.id }, undefined, 4000);
        if (!current?.pending) throw new Error('recovery_connection_changed');
      }
      result = { id: job.id, modelKey: result.modelKey, text: result.text, usage: result.usage };
    } catch {
      result = { id: job.id, error: 'host_completion_failed' };
    }
    if (epoch !== generation) return;
    // Deliver once. Transport failure must not reissue a paid model request.
    await localCall(pi, 'models', { action: 'settle', ...result }, undefined, 4000);
  }
  async function tick(epoch) {
    try { await pumpOnce(); } catch { /* Offline engine or revoked grants; no prompt/credential logging. */ }
    if (!stopped && epoch === generation) timer = setTimeout(() => void tick(epoch), 1000);
  }
  return {
    record, pumpOnce,
    start() { if (!stopped) return; stopped = false; const epoch = ++generation; void tick(epoch); },
    stop() { stopped = true; generation++; clearTimeout(timer); },
  };
}
module.exports = { createHostModelWorker, readModelRoute };
