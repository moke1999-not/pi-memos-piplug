import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

const modelKeyPattern = /^[^\s\u0000-\u001f/]+\/[^\s\u0000-\u001f]+$/;
export function validModelRoute(route) {
  return route && typeof route === 'object' && typeof route.sessionId === 'string' &&
    /^[\w:-]{1,180}$/.test(route.sessionId) && typeof route.turnId === 'string' &&
    /^[\w:-]{1,180}$/.test(route.turnId) && typeof route.modelKey === 'string' &&
    route.modelKey.length <= 512 && modelKeyPattern.test(route.modelKey) && Number.isSafeInteger(route.observedAt) &&
    route.observedAt <= Date.now() + 1000 && Date.now() - route.observedAt <= 24 * 60 * 60 * 1000;
}

export function validRecoveryReview(review) {
  return review && typeof review === 'object' && /^[\w:-]{1,180}$/.test(review.sessionId ?? '') &&
    /^[a-f0-9]{64}$/.test(review.scope ?? '') && /^[a-f0-9]{64}$/.test(review.reviewId ?? '') &&
    typeof review.modelKey === 'string' && review.modelKey.length <= 512 && modelKeyPattern.test(review.modelKey) &&
    Number.isSafeInteger(review.expiresAt) && review.expiresAt > Date.now() && review.expiresAt <= Date.now() + 300000;
}

/** Authenticated, one-delivery queue. A timed-out model call is never replayed. */
export function createHostModelQueue({ timeoutMs = 85000, maxPending = 24 } = {}) {
  const context = new AsyncLocalStorage();
  const jobs = new Map();
  let closed = false;
  return {
    run(route, work, signal) {
      if (route !== undefined && !validModelRoute(route)) throw new Error("Invalid host model route");
      return context.run({ route: route ? Object.freeze({ ...route }) : undefined, signal }, work);
    },
    runReviewed(recoveryReview, work, signal, checkConnection) {
      if (!validRecoveryReview(recoveryReview)) throw new Error('Invalid recovery review');
      return context.run({ recoveryReview: Object.freeze({ ...recoveryReview }), signal, checkConnection }, work);
    },
    complete(input) {
      const { route, recoveryReview, signal, checkConnection } = context.getStore() ?? {};
      if (closed || !(recoveryReview ? validRecoveryReview(recoveryReview) : validModelRoute(route))) return Promise.reject(new Error("Host model route unavailable; start a new managed Agent turn"));
      input = { ...input, signal: signal && input.signal ? AbortSignal.any([signal, input.signal]) : signal ?? input.signal };
      if (jobs.size >= maxPending) return Promise.reject(new Error('Host model queue full'));
      if (!Array.isArray(input.messages)) return Promise.reject(new Error('Invalid model messages'));
      const system = [];
      const messages = [];
      for (const message of input.messages) {
        if (!message || typeof message.content !== 'string' || !['system', 'user', 'assistant'].includes(message.role)) {
          return Promise.reject(new Error('Unsupported model message'));
        }
        if (message.role === 'system') system.push(message.content);
        else messages.push({ role: message.role, content: message.content });
      }
      const systemText = system.join('\n\n');
      if (!messages.length || systemText.length > 32768 || messages.reduce((n, message) => n + message.content.length, 0) > 200000) {
        return Promise.reject(new Error('Model input exceeds host limits'));
      }
      if (input.signal?.aborted) return Promise.reject(new Error('Host model request cancelled'));
      return new Promise((resolve, reject) => {
        const id = randomUUID();
        const startedAt = Date.now();
        const finish = (error, value) => {
          clearTimeout(timer);
          input.signal?.removeEventListener('abort', abort);
          jobs.delete(id);
          if (error) reject(error); else resolve(value);
        };
        const abort = () => finish(new Error('Host model request cancelled'));
        const requestedTimeout = Number.isFinite(input.timeoutMs) ? Math.max(1, input.timeoutMs) : timeoutMs;
        const expiresAt = Math.min(startedAt + Math.min(timeoutMs, requestedTimeout), recoveryReview?.expiresAt ?? Infinity);
        const timer = setTimeout(() => finish(new Error('Host model request timed out')), expiresAt - startedAt);
        timer.unref?.();
        jobs.set(id, { public: { id, ...(recoveryReview ? { recoveryReview: { ...recoveryReview } } : { route: { ...route } }), system: systemText, messages, expiresAt }, delivered: false, finish, startedAt, checkConnection });
        input.signal?.addEventListener('abort', abort, { once: true });
      });
    },
    take() {
      for (const job of jobs.values()) {
        if (!job.delivered && job.public.expiresAt > Date.now()) {
          job.delivered = true;
          return job.public;
        }
      }
      return null;
    },
    isPending(id) {
      const job = jobs.get(id);
      return !!job?.delivered && job.public.expiresAt > Date.now();
    },
    async check(id) {
      const job = jobs.get(id);
      if (!job || !this.isPending(id)) return { pending: false };
      let current = false;
      try { current = !job.checkConnection || await job.checkConnection(); } catch { /* Changed or unavailable is a revoked approval. */ }
      if (!current) job.finish(new Error('Recovery model connection changed; review the task again'));
      return { pending: current && this.isPending(id) };
    },
    settle(input) {
      const job = jobs.get(input?.id);
      if (!job?.delivered || job.public.expiresAt <= Date.now()) return { accepted: false };
      if (input.error) {
        job.finish(new Error('PI-Desktop model completion failed; check model availability and plugin grants'));
      } else if (input.modelKey !== (job.public.recoveryReview ?? job.public.route).modelKey || typeof input.text !== 'string' || !input.text.trim() || input.text.length > 1000000) {
        job.finish(new Error('Invalid host model response'));
      } else {
        const usage = input.usage && {
          inputTokens: Number.isSafeInteger(input.usage.inputTokens) ? Math.max(0, input.usage.inputTokens) : 0,
          outputTokens: Number.isSafeInteger(input.usage.outputTokens) ? Math.max(0, input.usage.outputTokens) : 0,
        };
        job.finish(null, { text: input.text, model: input.modelKey, usage, durationMs: Date.now() - job.startedAt });
      }
      return { accepted: true };
    },
    close() {
      closed = true;
      for (const job of [...jobs.values()]) job.finish(new Error('Host model bridge stopped'));
    },
  };
}
