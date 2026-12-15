import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { prepareSkillStorage } from '../prepare-engine.mjs';

const root = process.env.MEMOS_TEST_ENGINE_ROOT;
await prepareSkillStorage(root, true);
const requireEngine = createRequire(join(root, 'package.json'));
const dist = join(dirname(requireEngine.resolve('@memtensor/memos-local-plugin/package.json')), 'dist/core');
const load = name => import(pathToFileURL(join(dist, name)));
const { createEpisodeRecovery, isRecovering } = await load('pipeline/pi-recovery.mjs');
const { createLlmClientWithProvider } = await load('llm/client.js');
const { scoreHuman } = await load('reward/human-scorer.js');
const { createCaptureEventBus } = await load('capture/events.js');
const { attachRewardSubscriber } = await load('reward/subscriber.js');
const { attachL2Subscriber } = await load('memory/l2/subscriber.js');
const { attachL3Subscriber } = await load('memory/l3/subscriber.js');
const { attachSkillSubscriber } = await load('skill/subscriber.js');
const { EventEmitter } = await import('node:events');

function fixture(work) {
  const row = { id: 'task', sessionId: 'session', status: 'closed', traceIds: ['trace'], ownerAgentKind: 'pi-desktop', ownerProfileId: 'scope', rTask: null, meta: {} };
  const handle = {
    db: { raw: {
      prepare: () => ({ get: () => ({ episode_id: 'task', owner_agent_kind: 'pi-desktop', owner_profile_id: 'scope', user_text: 'New synthetic evidence' }) }),
      transaction: immediate => ({ immediate }),
    } },
    repos: { episodes: { getById: () => row, updateMeta: (_id, patch) => Object.assign(row.meta, patch) } },
    algorithm: { lightweightMemory: { enabled: false } },
  };
  const recovery = createEpisodeRecovery(handle, {
    ensureLive() {}, ownedByCurrent: () => true, rewardWasSkipped: () => false, episodeRewardIsDirty: () => row.rTask == null,
    recoverDirtyClosedEpisodes: () => work(row),
  });
  return { row, run: (signal = new AbortController().signal, checkConnection = () => true) => recovery.recover('task', recovery.review('task').revision, signal, { endpoints: new Set(), checkConnection }) };
}
const input = { episodeSummary: { episodeId: 'task', text: 'A new synthetic Python task' }, feedback: [] };
const config = { provider: 'host', model: 'synthetic', temperature: 0, maxRetries: 0, fallbackToHost: false };
const success = { text: JSON.stringify({ goal_achievement: 0.9, process_quality: 0.9, user_satisfaction: 0.9 }), durationMs: 1 };

test('failed recovery scoring cannot become a heuristic reward', async () => {
  const llm = { completeJson: async () => { throw Error('synthetic transport failure'); } };
  const f = fixture(async row => { row.rTask = (await scoreHuman(input, { llm, cfg: { llmScoring: true } })).rHuman; });
  await f.run().catch(() => {});
  assert.equal(f.row.rTask, null);
  assert.equal(f.row.meta.piRecovery.status, 'failed');
  assert.equal((await scoreHuman(input, { llm, cfg: { llmScoring: true } })).source, 'heuristic');
});

test('a caught reflection failure permanently stops later recovery model calls and reward writes', async () => {
  let calls = 0;
  const llm = createLlmClientWithProvider(config, { name: 'host', async complete() { calls++; if (calls === 1) throw Error('revoked synthetic authorization'); return success; } });
  const f = fixture(async row => {
    await llm.complete('Synthetic reflection').catch(() => {});
    row.rTask = (await scoreHuman(input, { llm, cfg: { llmScoring: true } })).rHuman;
  });
  await f.run().catch(() => {});
  assert.equal(f.row.rTask, null);
  assert.equal(f.row.meta.piRecovery.status, 'failed');
  assert.equal(calls, 1);
});

for (const mode of ['cancel', 'connection']) test(`late recovery result is rejected after ${mode}`, async () => {
  const controller = new AbortController(); let current = true;
  const llm = createLlmClientWithProvider(config, { name: 'host', async complete() { if (mode === 'cancel') controller.abort(); else current = false; return success; } });
  const f = fixture(async row => { row.rTask = (await scoreHuman(input, { llm, cfg: { llmScoring: true } })).rHuman; });
  await f.run(controller.signal, () => current).catch(() => {});
  assert.equal(f.row.rTask, null);
  assert.equal(f.row.meta.piRecovery.status, 'failed');
});

test('reward drain keeps the route and recovery state of each queued episode', async () => {
  const route = new AsyncLocalStorage();
  const bus = createCaptureEventBus();
  const observed = [];
  const subscriber = attachRewardSubscriber(bus, {
    async run({ episodeId }) {
      await Promise.resolve();
      observed.push({ episodeId, route: route.getStore(), recovering: isRecovering() });
    },
  }, { feedbackWindowSec: 600 });
  const enqueue = episodeId => bus.emit({ kind: 'capture.done', result: { episodeId, traceIds: ['trace'] } });
  try {
    route.run('ordinary-route', () => enqueue('ordinary'));
    const recovering = fixture(async () => {
      enqueue('reviewed');
      await subscriber.drain();
    });
    await route.run('reviewed-route', () => recovering.run());
    assert.deepEqual(observed, [
      { episodeId: 'ordinary', route: 'ordinary-route', recovering: false },
      { episodeId: 'reviewed', route: 'reviewed-route', recovering: true },
    ]);
    observed.length = 0;
    await route.run('reviewed-route', () => fixture(async () => enqueue('reviewed')).run());
    await route.run('ordinary-route', () => subscriber.drain());
    assert.deepEqual(observed, [{ episodeId: 'reviewed', route: 'reviewed-route', recovering: true }]);
  } finally {
    subscriber.stop();
  }
});

test('queued L2, L3 and skill work keeps its emitting route', async () => {
  const route = new AsyncLocalStorage();
  const observed = [];
  const observe = name => observed.push([name, route.getStore()]);
  const log = {
    child: () => log,
    debug() {}, error() {},
    info(event, fields) { if (event === 'run.start' && fields.trigger === 'l2.policy.induced') observe('L3'); },
  };
  const bus = () => {
    const emitter = new EventEmitter();
    return {
      on(event, handler) { emitter.on(event, handler); return () => emitter.off(event, handler); },
      emit(event) { emitter.emit(event.kind, event); },
    };
  };
  const rewardBus = bus(), l2Bus = bus();
  const repos = {
    traces: { getById() { observe('L2'); return null; } },
    policies: { list: () => [], getById() { observe('skill'); return null; } },
    skills: { list: () => [] },
    skillTrials: { listPendingForEpisode: () => [] },
    tracePolicyLinks: { getLinkedPolicyIds: () => [] },
  };
  const l2 = attachL2Subscriber({ rewardBus, l2Bus, repos, log });
  const l3 = attachL3Subscriber({ l2Bus, l3Bus: bus(), repos, log, config: {} });
  const skill = attachSkillSubscriber({ rewardBus, l2Bus, bus: bus(), repos, log, config: {} });
  try {
    for (const identity of ['first', 'second']) route.run(identity, () => {
      rewardBus.emit({ kind: 'reward.updated', result: { episodeId: 'task', traceIds: ['trace'], rHuman: 0.6 } });
      l2Bus.emit({ kind: 'l2.policy.induced', episodeId: 'task', policyId: identity });
    });
    await Promise.all([l2.drain(), l3.drain(), skill.flush()]);
    for (const name of ['L2', 'L3', 'skill']) {
      assert.deepEqual(observed.filter(([layer]) => layer === name).map(([, identity]) => identity), ['first', 'second'], name);
    }
  } finally {
    l2.detach(); l3.detach(); skill.dispose();
  }
});
