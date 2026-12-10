import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createSkillDiagnostics, diagnosticFile, readExistingSkillCore, validateDiagnosticsArgs } from '../skill-diagnostics.mjs';
import { createSkillServer } from '../skill-engine.mjs';

const scratch = process.env.PI_SCRATCH_DIR;
const skip = !scratch && 'Set PI_SCRATCH_DIR to the task scratch directory for isolated SQLite fixtures';
const scope = 'a'.repeat(64), other = 'b'.repeat(64), absent = 'c'.repeat(64);
const ns = profileId => ({ agentKind: 'pi-desktop', profileId });
const config = {
  llm: { apiKey: 'PRIVATE_CONFIG_KEY', endpoint: 'https://private.example.invalid' },
  algorithm: {
    lightweightMemory: { enabled: false },
    skill: { minSupport: 3, minGain: 0.1, candidateTrials: 4, minEtaForRetrieval: 0.6, archiveEta: 0.2, apiKey: 'PRIVATE_ALGORITHM_KEY' },
    reward: { gamma: 0.9, feedbackWindowSec: 30, minExchangesForCompletion: 1 },
    retrieval: { weightCosine: 0.73, weightPriority: 0.27, mmrLambda: 0.7, endpoint: 'PRIVATE_ENDPOINT', token: 123, llmFilterEnabled: true },
  },
};
const schema = `
CREATE TABLE sessions (id TEXT PRIMARY KEY, owner_agent_kind TEXT, owner_profile_id TEXT, started_at INTEGER, last_seen_at INTEGER);
CREATE TABLE episodes (id TEXT PRIMARY KEY, owner_agent_kind TEXT, owner_profile_id TEXT, session_id TEXT, started_at INTEGER, ended_at INTEGER, status TEXT, r_task REAL, meta_json TEXT);
CREATE TABLE traces (id TEXT PRIMARY KEY, owner_agent_kind TEXT, owner_profile_id TEXT, episode_id TEXT, session_id TEXT, ts INTEGER, turn_id INTEGER, user_text TEXT, agent_text TEXT, summary TEXT, tool_calls_json TEXT, reflection TEXT, value REAL, alpha REAL, r_human REAL, priority REAL, tags_json TEXT, error_signatures_json TEXT);
CREATE TABLE policies (id TEXT PRIMARY KEY, owner_agent_kind TEXT, owner_profile_id TEXT, title TEXT, trigger TEXT, procedure TEXT, verification TEXT, boundary TEXT, status TEXT, support INTEGER, gain REAL, skill_eligible INTEGER, experience_type TEXT, evidence_polarity TEXT, source_episodes_json TEXT, updated_at INTEGER);
CREATE TABLE world_model (id TEXT PRIMARY KEY, owner_agent_kind TEXT, owner_profile_id TEXT, title TEXT, body TEXT, status TEXT, confidence REAL, structure_json TEXT, policy_ids_json TEXT, updated_at INTEGER);
CREATE TABLE skills (id TEXT PRIMARY KEY, owner_agent_kind TEXT, owner_profile_id TEXT, name TEXT, status TEXT, support INTEGER, gain REAL, eta REAL, trials_attempted INTEGER, trials_passed INTEGER, updated_at INTEGER);
CREATE TABLE feedback (id TEXT PRIMARY KEY, owner_agent_kind TEXT, owner_profile_id TEXT, ts INTEGER, episode_id TEXT, trace_id TEXT, channel TEXT, polarity TEXT, magnitude REAL);
CREATE TABLE l2_candidate_pool (id TEXT PRIMARY KEY, owner_agent_kind TEXT, owner_profile_id TEXT, policy_id TEXT, similarity REAL, expires_at INTEGER);
CREATE TABLE skill_trials (id TEXT PRIMARY KEY, owner_agent_kind TEXT, owner_profile_id TEXT, skill_id TEXT, episode_id TEXT, trace_id TEXT, status TEXT, created_at INTEGER, resolved_at INTEGER);
CREATE TABLE api_logs (id INTEGER PRIMARY KEY, owner_agent_kind TEXT DEFAULT 'unknown', owner_profile_id TEXT DEFAULT 'default', tool_name TEXT, input_json TEXT, output_json TEXT, success INTEGER, duration_ms INTEGER, called_at INTEGER);
`;
async function seed(filename, owner, count) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(filename);
  try {
    db.exec(schema);
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)').run('session1', 'pi-desktop', owner, 100, 300);
    db.prepare('INSERT INTO episodes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('episode1', 'pi-desktop', owner, 'session1', 100, 300, 'closed', 0.9, JSON.stringify({ reward: { skipped: false, reason: 'completed' }, closeReason: 'finalized', privatePrompt: 'PRIVATE_EPISODE_METADATA' }));
    const insert = db.prepare('INSERT INTO traces VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (let index = 1; index <= count; index++) {
      insert.run('t' + String(index).padStart(3, '0'), 'pi-desktop', owner, 'episode1', 'session1', 1000 + Math.floor(index / 3), 1000, owner === scope ? 'python request ' + index : 'OTHER_SCOPE_TEXT', 'assistant step ' + index, 'summary ' + index,
        JSON.stringify([{ name: 'exec', input: { code: 'print(1)', apiKey: 'PRIVATE_TOOL_KEY' }, output: 'result 1', errorCode: index === 25 ? 'E_FIXTURE' : null }]), 'reflection', 0.8, 0.7, 0.9, 0.5, '["python"]', index === 25 ? '["E_FIXTURE"]' : '[]');
    }
    insert.run('foreign', 'pi-desktop', absent, 'episode1', 'session1', 1000, 1000, 'FOREIGN_NAMESPACE_TEXT', '', '', '[]', '', 0, 0, null, 0, '[]', '[]');
    const policy = db.prepare('INSERT INTO policies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const [id, support, gain, type] of [['p-blocked', 1, 0.01, 'success_pattern'], ['p-eligible', 5, 0.4, 'success_pattern'], ['p-negative', 5, 0.4, 'failure_avoidance']]) {
      policy.run(id, 'pi-desktop', owner, 'Python policy ' + id, 'python', 'Write and verify Python', 'check output', 'python', 'active', support, gain, 1, type, 'positive', '["episode1"]', 200);
    }
    db.prepare('INSERT INTO world_model VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('world1', 'pi-desktop', owner, 'Python world', 'Use executable examples', 'active', 0.8, '{"environment":[],"inference":[],"constraints":[]}', '["p-eligible"]', 200);
    db.prepare('INSERT INTO skills VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('skill1', 'pi-desktop', owner, 'python-fixture', 'candidate', 5, 0.4, 0.4, 1, 1, 200);
    db.prepare('INSERT INTO feedback VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('feedback1', 'pi-desktop', owner, 200, 'episode1', 't001', 'explicit', 'positive', 1);
    db.prepare('INSERT INTO l2_candidate_pool VALUES (?, ?, ?, ?, ?, ?)').run('candidate1', 'pi-desktop', owner, 'p-eligible', 0.8, 10000);
    db.prepare('INSERT INTO skill_trials VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('trial1', 'pi-desktop', owner, 'skill1', 'episode1', 't001', 'pending', 200, null);
    const log = db.prepare('INSERT INTO api_logs (id, tool_name, input_json, output_json, success, duration_ms, called_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    log.run(1, 'memos_search', JSON.stringify({ query: 'python request', topK: { tier2: 5 }, prompt: 'PRIVATE_PROMPT', apiKey: 'PRIVATE_LOG_KEY' }), JSON.stringify({ candidates: [{ refId: 't001', refKind: 'trace', tier: 2, score: 0.91, reason: 'tag match', snippet: 'python' }, { refId: 'p-eligible', refKind: 'policy', score: 0.7 }], filtered: [{ refId: 't001', refKind: 'trace', score: 0.91 }], droppedByLlm: [{ refId: 'p-eligible', refKind: 'policy', reason: 'not relevant' }], stats: { count: 2, llmFilterCalled: true, token: 123 }, endpoint: 'PRIVATE_ENDPOINT' }), 1, 12, 500);
    log.run(2, 'system_error', JSON.stringify({ query: 'PRIVATE_EVENT_QUERY', prompt: 'PRIVATE_EVENT_PROMPT', provider: 'host', model: 'fixture-model', op: 'skill.generate' }), JSON.stringify({ phase: 'generation', error: 'timeout Bearer PRIVATE_BEARER apiKey=PRIVATE_KEY at https://example.invalid/private', apiKey: 'PRIVATE_EVENT_KEY' }), 0, 13, 500);
    db.prepare('INSERT INTO api_logs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(3, 'pi-desktop', absent, 'other_scope', '{}', '{}', 1, 0, 501);
  } finally { db.close(); }
}
async function fixture(t) {
  const root = await mkdtemp(join(scratch, 'memos-readonly-diagnostics-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'skill-engine');
  const filenames = {};
  for (const [owner, count] of [[scope, 57], [other, 1]]) {
    const data = join(engineRoot, 'scopes', owner, 'data');
    await mkdir(data, { recursive: true });
    filenames[owner] = join(data, 'memos.db');
    await seed(filenames[owner], owner, count);
  }
  const read = createSkillDiagnostics({ engineRoot, getConfig: async () => ({ config, source: 'configured' }) });
  return { root, engineRoot, filenames, read };
}

test('SQLite diagnostic overview uses actual configured thresholds and persisted evidence', { skip }, async t => {
  const { read } = await fixture(t);
  const result = await read(ns(scope), 'diagnostics', { page: 1, limit: 50 });
  assert.equal(result.readOnly, true);
  assert.equal(result.counts.traces, 57);
  assert.equal(result.counts.episodes, 1);
  assert.equal(result.counts.apiLogs, 2);
  assert.equal(result.counts.candidates, 1);
  assert.deepEqual(result.counts.skillsByStatus, { candidate: 1 });
  assert.deepEqual(result.counts.trialsByStatus, { pending: 1 });
  assert.equal(result.thresholds.source, 'configured');
  assert.equal(result.thresholds.algorithm.skill.minSupport, 3);
  assert.equal(result.thresholds.algorithm.retrieval.weightCosine, 0.73);
  assert.equal(result.rewards.scoredEpisodes, 1);
  assert.equal(result.rewards.scoredTraces, 57);
  const policies = new Map(result.generation.policies.items.map(item => [item.id, item]));
  assert.deepEqual(policies.get('p-blocked').reasons, ['support_below_threshold', 'gain_below_threshold']);
  assert.equal(policies.get('p-eligible').eligible, true);
  assert.equal(policies.get('p-negative').eligible, false);
  assert.ok(policies.get('p-negative').reasons.includes('no_success_anchor'));
  assert.deepEqual(result.generation.skills.items[0].reasons, ['needs_candidate_trials', 'eta_below_promotion_threshold']);
  assert.equal(result.generation.known, false);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_|endpoint|apiKey|FOREIGN_NAMESPACE_TEXT/);
});

test('all 57 timeline steps paginate beyond twenty, retain roles, tool results, errors and scores', { skip }, async t => {
  const { read } = await fixture(t);
  const pages = [];
  for (const page of [1, 2, 3]) pages.push(await read(ns(scope), 'timeline', { episodeId: 'episode1', page, limit: 20 }));
  assert.deepEqual(pages.map(page => page.items.length), [20, 20, 17]);
  assert.equal(pages[0].total, 57);
  const items = pages.flatMap(page => page.items);
  assert.equal(new Set(items.map(item => item.id)).size, 57);
  assert.equal(items[24].id, 't025');
  assert.equal(items[24].agentText, 'assistant step 25');
  assert.equal(items[24].toolCalls[0].output, 'result 1');
  assert.equal(items[24].toolCalls[0].errorCode, 'E_FIXTURE');
  assert.deepEqual(items[24].errorSignatures, ['E_FIXTURE']);
  assert.deepEqual(items[24].roles, ['user', 'assistant', 'tool']);
  assert.equal(items[24].roleSource, 'inferred');
  assert.equal(items[24].rHuman, 0.9);
  assert.equal(items[24].episodeRTask, 0.9);
  assert.equal(items[24].value, 0.8);
  const next = await read(ns(scope), 'timeline', { episodeId: 'episode1', sinceId: pages[0].items.at(-1).id, limit: 20 });
  assert.deepEqual(next.items.map(item => item.id), pages[1].items.map(item => item.id));
  assert.equal((await read(ns(scope), 'timeline', { episodeId: 'episode1', page: 99 })).items.length, 0);
  const episodes = await read(ns(scope), 'episodes', { page: 1 });
  assert.equal(episodes.items[0].traceCount, 57);
  assert.equal(episodes.items[0].rewardReason, 'completed');
  assert.equal(episodes.items[0].rewardSkipped, false);
  assert.equal(episodes.items[0].preview, 'summary 1');
  assert.doesNotMatch(JSON.stringify([pages, episodes]), /PRIVATE_|FOREIGN_NAMESPACE_TEXT/);
});

test('scope isolation, policy/world browsing and inspect do not change databases or create a missing scope', { skip }, async t => {
  const { read, engineRoot, filenames } = await fixture(t);
  const before = await readFile(filenames[scope]);
  const dirBefore = await readdir(join(engineRoot, 'scopes'));
  assert.equal((await read(ns(other), 'diagnostics', {})).counts.traces, 1);
  assert.equal((await read(ns(scope), 'policies', { limit: 2 })).items.length, 2);
  assert.equal((await read(ns(scope), 'policies', { page: 2, limit: 2 })).items.length, 1);
  const worlds = await read(ns(scope), 'world_models', {});
  assert.equal(worlds.items[0].id, 'world1');
  assert.equal((await read(ns(scope), 'inspect', { kind: 'world_model', id: 'world1' })).body, 'Use executable examples');
  assert.equal((await read(ns(scope), 'inspect', { kind: 'policy', id: 'p-eligible' })).gain, 0.4);
  await assert.rejects(read(ns(scope), 'inspect', { kind: 'trace', id: 'foreign' }), { status: 404 });
  for (const action of ['diagnostics', 'episodes', 'policies', 'world_models', 'events', 'retrieval_debug', 'timeline']) {
    const result = await read(ns(absent), action, action === 'timeline' ? { episodeId: 'episode1', page: 1 } : { page: 1 });
    assert.equal(result.status, 'scope_missing');
  }
  assert.deepEqual(await readdir(join(engineRoot, 'scopes')), dirBefore);
  await assert.rejects(stat(join(engineRoot, 'scopes', absent)), { code: 'ENOENT' });
  assert.deepEqual(await readFile(filenames[scope]), before);
});

test('events are incremental by id even at equal timestamps and omit private log payloads', { skip }, async t => {
  const { read } = await fixture(t);
  const first = await read(ns(scope), 'events', { limit: 1 });
  assert.deepEqual(first.items.map(item => item.id), [1]);
  assert.deepEqual(first.nextCursor, { sinceId: 1 });
  const second = await read(ns(scope), 'events', { ...first.nextCursor, limit: 100 });
  assert.deepEqual(second.items.map(item => item.id), [2]);
  assert.equal(second.items[0].phase, 'generation');
  assert.equal(second.items[0].model, 'fixture-model');
  assert.equal(second.items[0].op, 'skill.generate');
  assert.equal(second.items[0].status, 'error');
  assert.doesNotMatch(JSON.stringify([first, second]), /PRIVATE_|example\.invalid|input_json|output_json|python request/);
  assert.equal((await read(ns(scope), 'events', { sinceId: 2 })).items.length, 0);
  assert.equal((await read(ns(scope), 'events', { sinceTimestamp: 499 })).items.length, 2);
  assert.equal((await read(ns(scope), 'events', { sinceTimestamp: 500 })).items.length, 0);
});

test('retrieval diagnostics retain real ranks and reasons, mark missing reasons unknown, and provide lexical-only query debugging', { skip }, async t => {
  const { read } = await fixture(t);
  const saved = await read(ns(scope), 'retrieval_debug', {});
  assert.equal(saved.total, 1);
  assert.equal(saved.mode, 'stored');
  assert.equal(saved.items[0].query, 'python request');
  assert.equal(saved.items[0].candidates[0].rank, 1);
  assert.equal(saved.items[0].candidates[0].score, 0.91);
  assert.equal(saved.items[0].candidates[0].reason, 'tag match');
  assert.equal(saved.items[0].candidates[1].reason, null);
  assert.equal(saved.items[0].candidates[1].reasonKnown, false);
  assert.equal(saved.items[0].droppedByLlm[0].reason, 'not relevant');
  assert.equal(saved.items[0].stats.count, 2);
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_|endpoint|apiKey|token/);
  const lexical = await read(ns(scope), 'retrieval_debug', { query: 'python', page: 2, limit: 20 });
  assert.equal(lexical.mode, 'lexical');
  assert.equal(lexical.total, 62);
  assert.equal(lexical.items.length, 20);
  assert.ok(lexical.items.every(item => item.score === null && item.reason === 'literal_substring_match'));
  const literal = await read(ns(scope), 'retrieval_debug', { query: "%' OR 1=1 --" });
  assert.equal(literal.total, 0);
});

test('readonly SQLite flags and query_only reject writes; unavailable configuration remains unknown', { skip }, async t => {
  const { engineRoot } = await fixture(t);
  const { DatabaseSync } = await import('node:sqlite');
  let checks = 0;
  const read = createSkillDiagnostics({ engineRoot, getConfig: async () => { throw new Error('PRIVATE_CONFIG_ERROR'); }, openDatabase: (filename, options) => {
    assert.equal(options.readOnly, true);
    const db = new DatabaseSync(filename, options);
    return {
      prepare: sql => db.prepare(sql),
      exec: sql => { db.exec(sql); assert.equal(db.prepare('PRAGMA query_only').get().query_only, 1); assert.throws(() => db.exec("INSERT INTO sessions(id) VALUES('write-must-fail')"), /readonly|read.only/i); checks++; },
      close: () => db.close(),
    };
  } });
  const result = await read(ns(scope), 'diagnostics', {});
  assert.equal(checks, 1);
  assert.equal(result.thresholds.known, false);
  assert.equal(result.thresholds.source, 'unknown');
  assert.equal(result.generation.policies.items[0].eligible, null);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_CONFIG_ERROR/);
});

test('diagnostic pagination, identifiers, cursors, status and query inputs are strictly validated', () => {
  for (const args of [{ page: 0 }, { page: null }, { page: '1' }, { page: 1.5 }, { limit: 0 }, { limit: null }, { limit: 51 }, { limit: '20' }, { sinceId: 1 }, { sinceTimestamp: -1 }, { sinceTimestamp: '1' }, { sinceId: 'x', sinceTimestamp: 1 }, { episodeId: '../escape' }, { q: 1 }, { status: 'deleted' }]) {
    assert.throws(() => validateDiagnosticsArgs('episodes', args), { status: 400 });
  }
  for (const args of [{ sinceId: -1 }, { sinceId: '1' }, { limit: 101 }]) assert.throws(() => validateDiagnosticsArgs('events', args), { status: 400 });
  assert.throws(() => validateDiagnosticsArgs('timeline', {}), { status: 400 });
  assert.throws(() => validateDiagnosticsArgs('inspect', { kind: 'anything', id: 'x' }), { status: 400 });
  assert.throws(() => validateDiagnosticsArgs('retrieval_debug', { query: ' ' }), { status: 400 });
  assert.throws(() => validateDiagnosticsArgs('retrieval_debug', { query: 'x'.repeat(513) }), { status: 400 });
  assert.equal(validateDiagnosticsArgs('events', { limit: 100, sinceId: 0 }).limit, 100);
});

test('symlinked scopes and linked SQLite sidecars are refused before opening SQLite', { skip }, async t => {
  const { root, engineRoot, filenames } = await fixture(t);
  const linked = 'd'.repeat(64);
  try { await symlink(join(engineRoot, 'scopes', scope), join(engineRoot, 'scopes', linked), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('Symlink creation not permitted'); return; } throw error; }
  let opened = 0;
  const read = createSkillDiagnostics({ engineRoot, openDatabase: () => { opened++; assert.fail('Unsafe path opened'); } });
  await assert.rejects(read(ns(linked), 'episodes', {}), { status: 403 });
  await assert.rejects(diagnosticFile(engineRoot, ['..', 'escape']), { status: 403 });
  try { await symlink(filenames[other], filenames[scope] + '-wal', 'file'); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('File symlink creation not permitted'); return; } throw error; }
  await assert.rejects(read(ns(scope), 'events', {}), { status: 403 });
  assert.equal(opened, 0);
});

test('HTTP diagnostics bypass openEngine, modelMode validation and model queue for every read action', { skip }, async t => {
  const { read } = await fixture(t);
  const token = 'e'.repeat(64);
  let opened = 0, models = 0;
  const { server, close } = createSkillServer({ token, readDiagnostics: read, openEngine: async () => { opened++; assert.fail('Diagnostics bootstrapped scope'); }, modelQueue: { run() { models++; assert.fail('Diagnostics entered model queue'); }, close() {} } });
  t.after(close);
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const url = 'http://127.0.0.1:' + server.address().port + '/v1/skills';
  const post = async (action, args, scopeId = scope) => fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ scope: scopeId, action, args }) });
  for (const action of ['diagnostics', 'episodes', 'policies', 'world_models', 'events', 'retrieval_debug', 'timeline', 'traces', 'inspect']) {
    const args = action === 'timeline' ? { page: 2, episodeId: 'episode1' } : action === 'inspect' ? { kind: 'trace', id: 't001' } : { page: 1 };
    const response = await post(action, args);
    assert.equal(response.status, 200, action + ': ' + await response.clone().text());
    await response.json();
  }
  const missing = await post('episodes', { page: 1 }, absent);
  assert.equal((await missing.json()).result.status, 'scope_missing');
  const invalid = await post('episodes', { page: 0 });
  assert.equal(invalid.status, 400);
  await invalid.json();
  assert.equal(opened, 0);
  assert.equal(models, 0);
});

test('existing initialized core is usable without bootstrap; absent provider fails closed', async () => {
  let reads = 0;
  const core = { listPolicies: async args => { reads++; assert.equal(args.ownerProfileId, scope); return [{ id: 'policy1', title: 'fixture' }]; }, countPolicies: async () => 1 };
  const result = await readExistingSkillCore(core, ns(scope), 'policies', { page: 1, limit: 2 });
  assert.equal(result.items[0].id, 'policy1');
  assert.equal(result.total, 1);
  assert.equal(reads, 1);
  await assert.rejects(readExistingSkillCore(null, ns(scope), 'diagnostics', {}), { status: 503 });
});

test('disk timeline has no upstream 500-row cap and invalid scoped cursors fail', { skip }, async t => {
  const { read, engineRoot } = await fixture(t);
  const large = 'd'.repeat(64), data = join(engineRoot, 'scopes', large, 'data');
  await mkdir(data, { recursive: true });
  await seed(join(data, 'memos.db'), large, 527);
  const result = await read(ns(large), 'timeline', { episodeId: 'episode1', page: 11, limit: 50 });
  assert.equal(result.total, 527);
  assert.equal(result.items.length, 27);
  assert.equal(result.items.at(-1).id, 't527');
  await assert.rejects(read(ns(scope), 'timeline', { episodeId: 'episode1', sinceId: 'foreign' }), { status: 400 });
  await assert.rejects(read(ns(scope), 'timeline', { episodeId: 'unknown-episode', sinceId: 't001' }), { status: 400 });
});

test('partial schema reports unknown counts, gates and thresholds rather than inventing defaults', { skip }, async t => {
  const { engineRoot } = await fixture(t);
  const partial = 'e'.repeat(64), data = join(engineRoot, 'scopes', partial, 'data');
  await mkdir(data, { recursive: true });
  const { DatabaseSync } = await import('node:sqlite');
  new DatabaseSync(join(data, 'memos.db')).close();
  const read = createSkillDiagnostics({ engineRoot });
  const result = await read(ns(partial), 'diagnostics', {});
  assert.equal(result.counts.traces, null);
  assert.equal(result.counts.skills, null);
  assert.equal(result.thresholds.source, 'unknown');
  assert.ok(result.generation.gates.every(gate => gate.status === 'unknown'));
  assert.equal((await read(ns(partial), 'episodes', {})).status, 'table_unavailable');
});

test('legacy skill list, get and export use disk without bootstrapping a disabled or absent scope', { skip }, async t => {
  const f = await fixture(t);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(f.filenames[scope]);
  db.exec('ALTER TABLE skills ADD COLUMN invocation_guide TEXT');
  db.prepare('UPDATE skills SET invocation_guide=? WHERE id=?').run('Use a documented function and verify the example.', 'skill1');
  db.close();
  const before = await readFile(f.filenames[scope]);
  let opened = 0, modeled = 0;
  const runtime = createSkillServer({ token: 'd'.repeat(64), readDiagnostics: f.read,
    openEngine: async () => { opened++; throw Error('must not bootstrap'); },
    modelQueue: { run() { modeled++; throw Error('must not invoke model'); }, close() {} },
  });
  await new Promise(done => runtime.server.listen(0, '127.0.0.1', done));
  t.after(() => runtime.close());
  async function call(profile, action, args = {}) {
    const response = await fetch('http://127.0.0.1:' + runtime.server.address().port + '/v1/skills', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + 'd'.repeat(64) },
      body: JSON.stringify({ scope: profile, action, args, modelMode: 'manual' }),
    });
    return { status: response.status, ...(await response.json()) };
  }
  const list = await call(scope, 'list'); assert.equal(list.status, 200); assert.equal(list.result[0].id, 'skill1');
  const detail = await call(scope, 'get', { skillId: 'skill1' }); assert.match(detail.result.invocationGuide, /documented function/);
  const exported = await call(scope, 'export', { skillId: 'skill1' }); assert.match(exported.result.content, /^---\n/); assert.match(exported.result.content, /verify the example/);
  assert.deepEqual((await call(absent, 'list')).result, []);
  assert.equal((await call(absent, 'get', { skillId: 'skill1' })).status, 404);
  assert.equal((await call(absent, 'export', { skillId: 'skill1' })).status, 404);
  assert.equal((await call(scope, 'list', { status: 'invalid' })).status, 400);
  assert.equal(opened, 0); assert.equal(modeled, 0);
  await assert.rejects(stat(join(f.engineRoot, 'scopes', absent)), { code: 'ENOENT' });
  assert.deepEqual(await readFile(f.filenames[scope]), before);
});

test('HTTP skill list pages reach all 125 SQLite skills without bootstrap, model calls, duplicates or scope/status leakage', { skip }, async t => {
  const f = await fixture(t);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(f.filenames[scope]);
  try {
    const insert = db.prepare('INSERT INTO skills VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (let index = 1; index <= 125; index++) {
      const id = 'skill' + String(index).padStart(3, '0');
      insert.run(id, 'pi-desktop', scope, id, 'active', 5, 0.4, 0.9, 4, 4, 1000 - index);
    }
    insert.run('archived-skill', 'pi-desktop', scope, 'Archived', 'archived', 1, 0, 0, 0, 0, 0);
    insert.run('foreign-profile-skill', 'pi-desktop', other, 'Wrong profile', 'active', 1, 0, 0, 0, 0, 5000);
    insert.run('foreign-agent-skill', 'other-agent', scope, 'Wrong agent', 'active', 1, 0, 0, 0, 0, 5000);
  } finally { db.close(); }
  const before = await readFile(f.filenames[scope]);
  const dirsBefore = await readdir(join(f.engineRoot, 'scopes'));
  let opened = 0, modeled = 0, reads = 0;
  const token = 'f'.repeat(64);
  const runtime = createSkillServer({ token,
    readDiagnostics: (...args) => { reads++; return f.read(...args); },
    openEngine: async () => { opened++; throw Error('must not bootstrap'); },
    modelQueue: { run() { modeled++; throw Error('must not invoke model'); }, complete() { modeled++; throw Error('must not call model'); }, close() {} },
  });
  await new Promise(done => runtime.server.listen(0, '127.0.0.1', done));
  t.after(() => runtime.close());
  async function call(args = {}, profile = scope) {
    const response = await fetch('http://127.0.0.1:' + runtime.server.address().port + '/v1/skills', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      // A host queue and manual mode deliberately mismatch: read-only list bypasses model routing.
      body: JSON.stringify({ scope: profile, action: 'list', args, modelMode: 'manual' }),
    });
    const payload = await response.json();
    return { status: response.status, ...payload };
  }
  const pages = [];
  for (const page of [1, 2, 3]) {
    const response = await call({ page, limit: 50, status: 'active' });
    assert.equal(response.status, 200);
    assert.equal(response.result.status, 'ok');
    assert.equal(response.result.readOnly, true);
    assert.equal(response.result.page, page);
    assert.equal(response.result.limit, 50);
    assert.equal(response.result.total, 125);
    pages.push(response.result);
  }
  assert.equal(reads, 3, 'one bounded SQLite read per explicit page');
  assert.deepEqual(pages.map(page => page.items.length), [50, 50, 25]);
  assert.deepEqual(pages.map(page => page.hasMore), [true, true, false]);
  const ids = pages.flatMap(page => page.items.map(item => item.id));
  assert.equal(new Set(ids).size, 125);
  assert.deepEqual(pages[2].items.map(item => item.id), Array.from({ length: 25 }, (_, index) => 'skill' + (index + 101)));
  assert.ok(pages.every(page => page.items.every(item => item.status === 'active')));
  const end = (await call({ page: 4, limit: 50, status: 'active' })).result;
  assert.deepEqual(end.items, []); assert.equal(end.total, 125); assert.equal(end.hasMore, false);
  const legacy = (await call({ status: 'active' })).result;
  assert.ok(Array.isArray(legacy)); assert.equal(legacy.length, 100);
  assert.deepEqual(legacy.map(item => item.id), ids.slice(0, 100));
  assert.equal((await call()).result.length, 100, 'unfiltered legacy list remains capped');
  assert.equal((await call({ page: 1, limit: 50 })).result.total, 127);
  assert.deepEqual((await call({ page: 1, status: 'archived' })).result.items.map(item => item.id), ['archived-skill']);
  assert.deepEqual((await call({ page: 1, status: 'candidate' })).result.items.map(item => item.id), ['skill1']);
  assert.equal((await call({ page: 1, status: 'active' }, other)).result.total, 0);
  assert.deepEqual((await call({ page: 1 }, other)).result.items.map(item => item.id), ['skill1']);
  const missing = (await call({ page: 3, limit: 50 }, absent)).result;
  assert.equal(missing.status, 'scope_missing'); assert.equal(missing.total, 0);
  assert.deepEqual(missing.items, []); assert.equal(missing.hasMore, false);
  assert.deepEqual((await call({}, absent)).result, []);
  const beforeInvalid = reads;
  for (const args of [{ page: 0 }, { page: -1 }, { page: null }, { page: '3' }, { page: 1.5 }, { page: Number.MAX_SAFE_INTEGER, limit: 50 }, { limit: 0 }, { limit: -1 }, { limit: null }, { limit: '50' }, { limit: 1.5 }, { limit: 51 }, { status: '' }, { status: null }, { status: 'deleted' }]) {
    assert.equal((await call(args)).status, 400, JSON.stringify(args));
  }
  assert.equal(reads, beforeInvalid, 'bad input rejected before SQLite');
  assert.equal(opened, 0); assert.equal(modeled, 0);
  assert.deepEqual(await readFile(f.filenames[scope]), before);
  assert.deepEqual(await readdir(join(f.engineRoot, 'scopes')), dirsBefore);
  await assert.rejects(stat(join(f.engineRoot, 'scopes', absent)), { code: 'ENOENT' });
});
