import assert from 'node:assert/strict';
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
const { createEpisodeRecovery } = await load('pipeline/pi-recovery.mjs');
const { createLlmClientWithProvider } = await load('llm/client.js');
const { scoreHuman } = await load('reward/human-scorer.js');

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
