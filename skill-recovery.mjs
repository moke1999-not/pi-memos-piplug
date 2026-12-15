import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';

const recoveryContext = new AsyncLocalStorage();
export const isRecovering = () => recoveryContext.getStore() !== undefined;

export function failRecovery() {
  const context = recoveryContext.getStore();
  const error = conflict('Recovery model request failed or authorization changed; review again');
  if (context) context.failure ??= error;
  return context?.failure ?? error;
}

export async function checkRecovery() {
  const context = recoveryContext.getStore();
  if (!context) return;
  if (context.failure) throw context.failure;
  try {
    context.signal?.throwIfAborted();
    if (context.checkConnection && !await context.checkConnection()) throw failRecovery();
    context.signal?.throwIfAborted();
    if (context.failure) throw context.failure;
  } catch { throw failRecovery(); }
}

export async function recoveryModelCall(work) {
  if (!isRecovering()) return work();
  try {
    await checkRecovery();
    const result = await work();
    await checkRecovery();
    return result;
  } catch { throw failRecovery(); }
}

export async function recoveryFetch(url, options) {
  const context = recoveryContext.getStore();
  if (!context) return fetch(url, options);
  return recoveryModelCall(async () => {
    if (!context.endpoints.has(new URL(url).href)) throw failRecovery();
    const signals = [options.signal, context.signal].filter(Boolean);
    const response = await fetch(url, { ...options, redirect: 'error', ...(signals.length && { signal: AbortSignal.any(signals) }) });
    if (!response.ok) throw failRecovery();
    return response;
  });
}

function conflict(message) {
  return Object.assign(new Error(message), { status: 409 });
}

// Runs inside MemoryCore so recovery uses the same scoring and evolution as capture.
export function createEpisodeRecovery(handle, {
  ensureLive, ownedByCurrent, rewardWasSkipped, episodeRewardIsDirty,
  recoverOpenEpisodesAsSessionEnd, recoverDirtyClosedEpisodes,
}) {
  const { episodes } = handle.repos;
  const getTrace = handle.db.raw.prepare(
    'SELECT episode_id, owner_agent_kind, owner_profile_id, turn_id, ts, user_text, agent_text, tool_calls_json FROM traces WHERE id = ?',
  );
  let activeId = null;

  function review(episodeId) {
    ensureLive();
    const row = episodes.getById(episodeId);
    if (!row || !ownedByCurrent(row)) throw Object.assign(new Error('Task not found'), { status: 404 });
    const evidence = createHash('sha256');
    let traceCount = 0;
    for (const id of new Set(row.traceIds ?? [])) {
      const trace = getTrace.get(id);
      if (!trace) continue;
      if (trace.episode_id !== episodeId || trace.owner_agent_kind !== row.ownerAgentKind || trace.owner_profile_id !== row.ownerProfileId) {
        throw conflict('Task contains evidence from another task or scope');
      }
      evidence.update(JSON.stringify([id, trace]));
      traceCount++;
    }
    const attempt = row.meta?.piRecovery ?? null;
    const blocked = handle.algorithm.lightweightMemory.enabled || row.meta?.lightweightMemory === true ? 'lightweight'
      : rewardWasSkipped(row) ? 'skipped'
      : !traceCount ? 'no_evidence'
      : activeId ? 'running'
      : row.status === 'open' && handle.sessionManager.getEpisode(episodeId) ? 'active_task'
      : null;
    const state = blocked ?? (episodeRewardIsDirty(row) ? 'dirty'
      : row.status === 'open' ? 'interrupted'
      : row.rTask == null ? 'unscored' : 'scored');
    const revision = evidence.update(JSON.stringify([row, state])).digest('hex');
    const lastAttempt = attempt && {
      id: attempt.id, startedAt: attempt.startedAt, finishedAt: attempt.finishedAt ?? null,
      status: attempt.status === 'running' && activeId !== episodeId ? 'interrupted' : attempt.status,
    };
    return { row, snapshot: {
      episodeId, sessionId: row.sessionId, traceCount, rTask: row.rTask ?? null, state, revision, lastAttempt,
      canRecover: ['dirty', 'interrupted', 'unscored'].includes(state),
    } };
  }

  async function recover(episodeId, expectedRevision, signal, connection) {
    signal?.throwIfAborted();
    const { row, attempt } = handle.db.raw.transaction(() => {
      const { row, snapshot } = review(episodeId);
      if (!snapshot.canRecover || snapshot.revision !== expectedRevision) throw conflict('Task recovery state changed; review the task again');
      const attempt = {
        id: randomUUID(), status: 'running', startedAt: Date.now(),
        previousCloseReason: row.meta?.closeReason ?? null,
        previousAbandonReason: row.meta?.abandonReason ?? null,
      };
      episodes.updateMeta(episodeId, { piRecovery: attempt });
      return { row, attempt };
    }).immediate();
    activeId = episodeId;
    let status = 'failed';
    try {
      const execute = () => row.status === 'open' ? recoverOpenEpisodesAsSessionEnd([row], false) : recoverDirtyClosedEpisodes([row]);
      await recoveryContext.run({ ...connection, signal }, async () => {
        await checkRecovery();
        await execute();
        await checkRecovery();
      });
      signal?.throwIfAborted();
      const updated = episodes.getById(episodeId);
      if (updated?.status === 'closed') {
        if (rewardWasSkipped(updated)) status = 'skipped';
        else if (updated.rTask != null && !episodeRewardIsDirty(updated)) status = 'scored';
      }
    } finally {
      activeId = null;
      episodes.updateMeta(episodeId, { piRecovery: { ...attempt, status, finishedAt: Date.now() } });
    }
    return review(episodeId).snapshot;
  }

  return { review: episodeId => review(episodeId).snapshot, recover };
}
