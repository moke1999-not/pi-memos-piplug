const { randomBytes } = require('node:crypto');
const revisionPattern = /^[a-f0-9]{64}$/;
const modelPattern = /^[^\s\u0000-\u001f/]+\/[^\s\u0000-\u001f]+$/;
const changed = () => new Error('恢复授权已失效，请重新审阅任务和模型连接。');

function safeHostReview(value, sessionId) {
  if (value?.protocolVersion !== 1 || value.sessionId !== sessionId || !revisionPattern.test(value.revision ?? '') ||
      typeof value.modelKey !== 'string' || value.modelKey.length > 512 || !modelPattern.test(value.modelKey) ||
      !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= Date.now() || value.expiresAt > Date.now() + 300000) return false;
  try {
    const url = new URL(value.endpoint);
    return !url.username && !url.password && !url.search && !url.hash &&
      (url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname));
  } catch { return false; }
}

/** A recovery approval is local, short-lived and scoped to one task, never a saved model route. */
function createHostRecovery(pi) {
  const reviews = new Map();
  const active = new Map();
  function prune() {
    for (const [key, value] of reviews) if (value.host.expiresAt <= Date.now()) reviews.delete(key);
  }
  return {
    async review({ sessionId, scope, snapshot, check }) {
      await check();
      prune();
      if (!snapshot.canRecover || snapshot.connection?.mode !== 'host' ||
          !revisionPattern.test(snapshot.connection.revision ?? '') || typeof pi.agent.reviewCompletion !== 'function') return { ...snapshot, connection: null };
      let host;
      try { host = await pi.agent.reviewCompletion({ sessionId }); } catch { host = null; }
      await check();
      if (!safeHostReview(host, sessionId)) return { ...snapshot, connection: null };
      const revision = randomBytes(32).toString('hex');
      if (reviews.size >= 32) reviews.delete(reviews.keys().next().value);
      reviews.set(revision, { sessionId, scope, episodeId: snapshot.episodeId, recordRevision: snapshot.revision,
        engineRevision: snapshot.connection.revision, host: { ...host } });
      return { ...snapshot, connection: { mode: 'host', revision, expiresAt: host.expiresAt, models: [
        { purpose: '聊天、评分与学习（跟随会话）', provider: host.providerName, model: host.modelKey, endpoint: host.endpoint },
        ...snapshot.connection.models,
      ] } };
    },
    async run({ sessionId, scope, args, signal, check }, execute) {
      prune();
      const approved = reviews.get(args.connectionRevision);
      // Consume before awaiting; failures require a fresh user review, never an automatic retry.
      reviews.delete(args.connectionRevision);
      if (!approved || approved.sessionId !== sessionId || approved.scope !== scope ||
          approved.episodeId !== args.episodeId || approved.recordRevision !== args.recordRevision) throw changed();
      signal?.throwIfAborted();
      await check();
      signal?.throwIfAborted();
      const route = { sessionId, scope, modelKey: approved.host.modelKey, reviewId: approved.host.revision, expiresAt: approved.host.expiresAt };
      active.set(route.reviewId, { route, signal, check });
      try { return await execute(route, approved.engineRevision); }
      finally { active.delete(route.reviewId); }
    },
    async authorize(route) {
      const approved = active.get(route?.reviewId);
      if (!approved || JSON.stringify(approved.route) !== JSON.stringify(route) || route.expiresAt <= Date.now()) throw changed();
      approved.signal?.throwIfAborted();
      await approved.check();
      approved.signal?.throwIfAborted();
      if (active.get(route.reviewId) !== approved) throw changed();
      return { reviewId: route.reviewId };
    },
    clear() { reviews.clear(); active.clear(); },
  };
}
module.exports = { createHostRecovery };
