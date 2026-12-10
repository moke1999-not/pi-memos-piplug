import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createHostModelQueue } from '../host-model-queue.mjs';
import { createSkillServer } from '../skill-engine.mjs';
import { createSkillDiagnostics } from '../skill-diagnostics.mjs';

const scope = 'a'.repeat(64), token = 'e'.repeat(64);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function fixture(t, options = {}) {
  const queue = createHostModelQueue();
  let opened = 0, prepared = 0;
  const service = createSkillServer({ token, modelQueue: queue, ...options, openEngine: async () => {
    opened++;
    return { async prepareTurn(input) { prepared++; return { sessionId: input.sessionId, episodeId: 'episode-test' }; }, async shutdown() {} };
  } });
  await new Promise(done => service.server.listen(0, '127.0.0.1', done));
  t.after(() => service.close());
  return { queue, counts: () => ({ opened, prepared }), async call(action, args, patch = {}) {
    const response = await fetch(`http://127.0.0.1:${service.server.address().port}/v1/skills`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ protocolVersion: 2, scope, modelMode: 'host', action, args, ...patch }),
    });
    return { status: response.status, ...await response.json() };
  } };
}
const turn = () => ({ sessionId: 'session-test', turnKey: 'turn-test', userText: 'Python', ts: Date.now() - 5 });
const route = input => ({ sessionId: input.sessionId, turnId: 'observed-turn', modelKey: 'account/vendor/model', observedAt: Date.now() });

test('host foreground reads the real SQLite diagnostics without bootstrap, model calls or database changes', async t => {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-host-literal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'scopes', scope, 'data'), { recursive: true });
  const file = join(dir, 'scopes', scope, 'data', 'memos.db');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE skills (id TEXT, name TEXT, owner_agent_kind TEXT, owner_profile_id TEXT);');
  db.prepare('INSERT INTO skills VALUES (?, ?, ?, ?)').run('skill-local', 'Python helper', 'pi-desktop', scope);
  db.prepare('INSERT INTO skills VALUES (?, ?, ?, ?)').run('skill-other', 'Python private', 'pi-desktop', 'b'.repeat(64));
  db.close();
  const before = hash(await readFile(file));
  const f = await fixture(t, { readDiagnostics: createSkillDiagnostics({ engineRoot: dir }) });
  const result = await f.call('start', turn(), { modelRoute: { modelKey: 'old-account/vendor/model' } });
  assert.equal(result.status, 200);
  assert.equal(result.result.recallMode, 'local_literal');
  assert.equal(result.result.lifecyclePending, true);
  assert.match(result.result.context, /"action":"invoke","skillId":"skill-local"/);
  assert.doesNotMatch(result.result.context, /skill-other|Python private/);
  assert.equal(result.result.episodeId, undefined);
  assert.deepEqual(f.counts(), { opened: 0, prepared: 0 });
  assert.equal(f.queue.take(), null);
  assert.equal(hash(await readFile(file)), before);
});

test('host lifecycle rejects missing, stale and foreign-turn model routes before opening a core', async t => {
  const f = await fixture(t), input = turn();
  for (const action of ['prepare', 'end']) for (const modelRoute of [undefined,
    { ...route(input), sessionId: 'other-session' }, { ...route(input), observedAt: input.ts - 1 },
    { ...route(input), observedAt: Date.now() + 10000 }, { ...route(input), observedAt: Date.now() - 86401000 }]) {
    const result = await f.call(action, input, { modelRoute });
    assert.equal(result.status, 409);
  }
  for (const action of ['start', 'prepare', 'end']) {
    const result = await f.call(action, input, { modelRoute: route(input), protocolVersion: 1 });
    assert.equal(result.status, 409);
    assert.match(result.error, /protocol changed/);
  }
  assert.deepEqual(f.counts(), { opened: 0, prepared: 0 });
  assert.equal(f.queue.take(), null);
  const valid = await f.call('prepare', input, { modelRoute: route(input) });
  assert.equal(valid.status, 200);
  assert.deepEqual(valid.result, { sessionId: input.sessionId, episodeId: 'episode-test' });
  assert.deepEqual(f.counts(), { opened: 1, prepared: 1 });
});

test('learning mode changes require restarting the engine before it opens a skill database', async t => {
  const f = await fixture(t, { lightweight: true }), input = turn();
  const previous = await f.call('prepare', input, { modelRoute: route(input) });
  assert.equal(previous.status, 409);
  assert.match(previous.error, /Learning mode changed/);
  assert.deepEqual(f.counts(), { opened: 0, prepared: 0 });
  const selected = await f.call('prepare', input, { lightweight: true, modelRoute: route(input) });
  assert.equal(selected.status, 200);
  assert.deepEqual(f.counts(), { opened: 1, prepared: 1 });
});
