import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { prepareSkillStorage } from '../prepare-engine.mjs';

const root = process.env.MEMOS_TEST_ENGINE_ROOT;
const requireEngine = createRequire(join(root, 'package.json'));
await prepareSkillStorage(root, true);
const dist = join(dirname(requireEngine.resolve('@memtensor/memos-local-plugin/package.json')), 'dist');
const load = path => import(pathToFileURL(join(dist, path)));
const { createEpisodeRecovery } = await load('core/pipeline/pi-recovery.mjs');
const { httpPostJson: chat } = await load('core/llm/fetcher.js');
const { httpPostJson: embed } = await load('core/embedding/fetcher.js');
const { makeEmbeddingRetryQueueRepo } = await load('core/storage/repos/embedding_retry_queue.js');

test('confirmed recovery does not retry 503s, follow redirects, or enqueue failed embeddings', async t => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    if (req.url === '/redirect') return res.writeHead(307, { Location: '/unexpected' }).end();
    res.writeHead(503).end('unavailable');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const log = { warn() {}, debug() {}, info() {} };
  const row = { id: 'task', sessionId: 'session', status: 'closed', traceIds: ['trace'], ownerAgentKind: 'pi-desktop', ownerProfileId: 'scope', meta: {} };
  const retryQueue = makeEmbeddingRetryQueueRepo({ prepare: () => assert.fail('Enqueued implicit recovery retry') });
  let approved = true;
  const handle = {
    db: { raw: {
      prepare: () => ({ get: () => ({ episode_id: 'task', owner_agent_kind: 'pi-desktop', owner_profile_id: 'scope', user_text: 'synthetic evidence' }) }),
      transaction: immediate => ({ immediate }),
    } },
    repos: { episodes: { getById: () => row, updateMeta: (_id, patch) => { Object.assign(row.meta, patch); } } },
    algorithm: { lightweightMemory: { enabled: false } },
  };
  const call = (send, path, provider) => send({ url: origin + path, provider, body: { text: 'synthetic evidence' }, maxRetries: 3, timeoutMs: 2000, log });
  const recovery = createEpisodeRecovery(handle, {
    ensureLive() {}, ownedByCurrent: () => true, rewardWasSkipped: () => false, episodeRewardIsDirty: () => true,
    async recoverDirtyClosedEpisodes() {
      await assert.rejects(call(chat, '/chat', 'controlled-chat'));
      await assert.rejects(call(embed, '/embedding', 'controlled-embedding'));
      await assert.rejects(call(chat, '/redirect', 'controlled-redirect'));
      await assert.rejects(call(embed, '/unapproved', 'controlled-unapproved'));
      approved = false;
      await assert.rejects(call(chat, '/stale', 'controlled-stale'));
      retryQueue.enqueue({ id: 'failed-embedding' });
    },
  });
  const before = recovery.review('task');
  const endpoints = new Set(['/chat', '/embedding', '/redirect', '/stale'].map(path => origin + path));
  const result = await recovery.recover('task', before.revision, AbortSignal.timeout(10000), { endpoints, checkConnection: () => approved });
  assert.equal(result.lastAttempt.status, 'failed');
  assert.deepEqual(requests, ['/chat', '/embedding', '/redirect']);
  await assert.rejects(recovery.recover('task', before.revision), { status: 409 });
  assert.deepEqual(requests, ['/chat', '/embedding', '/redirect']);
});
