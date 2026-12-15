import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { createSkillServer } from '../skill-engine.mjs';
import { createHostModelQueue } from "../host-model-queue.mjs";
import hostModels from "../host-model.cjs";
import { hostLifecycleFixture } from './host-lifecycle-fixture.mjs';
import { prepareSkillStorage } from '../prepare-engine.mjs';

const directory = fileURLToPath(new URL('../', import.meta.url));
const engineRoot = process.env.MEMOS_TEST_ENGINE_ROOT ?? directory;
const requireEngine = createRequire(join(engineRoot, 'package.json'));
await prepareSkillStorage(engineRoot, true);
const memos = await import(pathToFileURL(requireEngine.resolve('@memtensor/memos-local-plugin')));
const desktop = process.env.PI_DESKTOP_SOURCE ?? resolve(directory, '../pi-desktop-source');
const { TrustedExtensionRunner } = await import(pathToFileURL(join(desktop, 'packages/agent-runtime/dist/extensions/runner.js')));
const token = 'd'.repeat(64);
const agent = 'pi-desktop';

function model() {
  const observed = new Set();
  const calls = [];
  const llm = {
    provider: 'openai_compatible', model: 'deterministic-fixture', canStream: false,
    stats: () => ({ requests: 0 }), async close() {},
    async complete() {
      return { text: 'Write a named Python function with a docstring, implement it, then print a concrete example.', usage: {}, durationMs: 1 };
    },
    async completeJson(input, opts) {
      observed.add(opts.op);
      calls.push(opts.op);
      const defaults = {
        'session.intent.classify': { kind: 'task', confidence: 0.9, retrieval: 'default', reason: 'coding' },
        'session.relation.classify': { relation: 'new_task', confidence: 0.95, reason: 'separate task' },
        'reward.reward.r_human.v3': { goal_achievement: 0.96, process_quality: 0.96, user_satisfaction: 0.96, label: 'success', reason: 'clean implementation' },
        'capture.summarize': { summary: 'Python function scaffold with a docstring and runnable example' },
        'capture.alpha.reflection.score.v2': { alpha: 0.95, usable: true, reason: 'concrete evidence' },
        'l2.l2.induction.v2': {
          title: 'Python function scaffold', trigger: 'Implement a Python utility function',
          procedure: 'Write a Python def with a docstring, implement the function, then print a runnable example.',
          verification: 'The printed example meets the specification', boundary: 'Python utility functions',
          rationale: 'Repeated successful Python implementations with documented signatures', caveats: [], confidence: 0.9,
        },
        'l3.abstraction.v2': {
          title: 'Python function development', domain_tags: ['python'],
          environment: [{ label: 'Python standard environment', description: 'Use normal Python definitions and inline documentation.' }],
          inference: [{ label: 'Verify executable examples', description: 'Use a runnable example for every utility function.' }],
          constraints: [], body: 'Use a docstring and a runnable example.', confidence: 0.8, supersedes_world_ids: [],
        },
        'skill.crystallize': {
          name: 'python-function-scaffold', display_title: 'Python function scaffold',
          summary: 'Write Python functions with a docstring and a runnable print example', parameters: [],
          preconditions: ['A Python function has been requested'], steps: [
            { title: 'Write the Python signature', body: 'Write def with the requested signature and a clear docstring.' },
            { title: 'Verify the function', body: 'Implement the function, then use print to show its runnable example.' },
          ], examples: [{ input: 'Write a doubling function', expected: 'def double(n): return n * 2' }], tags: ['python'],
        },
      };
      if (opts.op === 'capture.reflection.batch.v3') {
        const payload = JSON.parse(input.find(message => message.role === 'user').content.split('\n\n')[0]);
        defaults[opts.op] = { scores: payload.steps.map(({ idx }) => ({ idx, reflection_text: 'I used a Python def and a docstring to define the contract, then printed an example to verify the result.', alpha: 0.95, usable: true, reason: 'specific evidence' })) };
      }
      assert.ok(Object.hasOwn(defaults, opts.op), 'Unhandled fixture operation: ' + opts.op);
      const failedTrial = opts.op === 'reward.reward.r_human.v3' && JSON.stringify(input).includes('failed_trial_');
      const value = failedTrial
        ? { goal_achievement: -0.95, process_quality: -0.95, user_satisfaction: -0.95, label: 'failure', reason: 'wrong result' }
        : defaults[opts.op] ?? {};
      opts.validate?.(value);
      return { value, raw: JSON.stringify(value), model: llm.model, durationMs: 1 };
    },
  };
  return { llm, observed, calls };
}

const sleep = (delay) => new Promise((done) => setTimeout(done, delay));

async function eventually(read, predicate) {
  const deadline = Date.now() + 10000;
  let result;
  do {
    result = await read();
    if (predicate(result)) return result;
    await sleep(25);
  } while (Date.now() < deadline);
  return result;
}

function bridge(cwd, sessionId) {
  const errors = [];
  return {
    cwd, sessionId,
    getModel: () => undefined, isIdle: () => true, abort() {}, hasPendingMessages: () => false,
    getContextUsage: () => undefined, getSystemPrompt: () => '',
    getActiveTools: () => [], getAllTools: () => [], setActiveTools() {},
    requestUi: async (_id, request) => ({ kind: request.kind, value: true }),
    publishCommands() {}, publishDiagnostics: (items) => errors.push(...items), errors,
  };
}

async function makeRunner(cwd, sessionId) {
  await mkdir(cwd, { recursive: true });
  const host = bridge(cwd, sessionId);
  const entry = join(directory, 'skill-extension.ts');
  const runner = new TrustedExtensionRunner({ bridge: host, specs: [{ id: entry, entry, label: 'MemOS', source: 'plugin', root: directory }] });
  await runner.load();
  const tool = runner.getAgentTools().find(({ name }) => name === 'memos_skill');
  assert.ok(tool, JSON.stringify(host.errors));
  let nextId = 0;
  return {
    runner, host,
    call: async (args) => JSON.parse((await tool.execute('test-call-' + ++nextId, args)).content[0].text),
  };
}

for (const [followModel, lightweight] of [[false, false], [true, false], [false, true]]) test(
  lightweight ? 'PI-Desktop lightweight mode saves traces without scoring or skill evolution' :
    `PI-Desktop runs MemOS capture, generation and the full skill trial lifecycle (${followModel ? 'host queue' : 'manual'})`,
  { timeout: 45000 }, async () => {
  const profile = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? directory, 'memos-skill-test-'));
  const previous = process.env.PI_DESKTOP_DATA_DIR;
  process.env.PI_DESKTOP_DATA_DIR = profile;
  const testModel = model();
  const hostFixture = followModel ? hostLifecycleFixture(memos, testModel.llm) : null;
  const llm = hostFixture?.llm ?? testModel.llm;
  const pipelineByScope = new Map();
  const recoveryByScope = new Map();
  const recoveryConnection = { revision: 'e'.repeat(64), ...(followModel ? { mode: 'host' } : {}), models: [{ purpose: 'test', endpoint: 'https://example.invalid/v1/chat/completions', model: 'fixture' }] };
  const databases = [];
  const skillEvents = [];
  const { server, close } = createSkillServer({ token, lightweight, modelQueue: hostFixture?.queue, recoveryConnection: async () => recoveryConnection, openEngine: async (namespace) => {
    const home = memos.resolveHome(agent, join(profile, namespace.profileId));
    await mkdir(home.dataDir, { recursive: true });
    const db = memos.openDb({ filepath: home.dbFile, agent });
    databases.push(db);
    memos.runMigrations(db);
    const config = structuredClone(memos.DEFAULT_CONFIG);
    const algorithm = config.algorithm;
    algorithm.lightweightMemory.enabled = lightweight;
    Object.assign(algorithm.reward, { feedbackWindowSec: 1, minExchangesForCompletion: 0, minContentCharsForCompletion: 0 });
    Object.assign(algorithm.l2Induction, { minSimilarity: 0.3, minEpisodesForInduction: 2 });
    algorithm.retrieval.llmFilterEnabled = false;
    Object.assign(algorithm.skill, { minSupport: 1, minGain: 0.001, candidateTrials: 1, cooldownMs: 0, archiveEta: 0.45 });
    const vector = new Float32Array([1, 0, 0]);
    const embedder = {
      provider: 'local', model: 'fixture', dimensions: 3,
      async embedOne() { return vector; }, async embedMany(texts) { return texts.map(() => vector); },
      async embedManySettled(texts) { return texts.map(() => ({ ok: true, vector })); },
      stats: () => ({}), async close() {},
    };
    const handle = memos.createPipeline({ agent, home, config, db, repos: memos.makeRepos(db), llm, reflectLlm: llm,
      namespace, embedder, log: memos.rootLogger.child({ channel: 'test' }) });
    handle.buses.skill.onAny(event => skillEvents.push(event));
    const core = memos.createMemoryCore(handle, home, 'fixture', { namespace, autoRecovery: false });
    await core.init();
    pipelineByScope.set(namespace.profileId, handle);
    recoveryByScope.set(namespace.profileId, core.episodeRecovery);
    return core;
  } });
  const instances = [];
  try {
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    const port = server.address().port;
    hostFixture?.start(port, token);
    const dir = join(profile, 'plugins', 'data', 'local.memos');
    await mkdir(join(dir, 'skill-engine'), { recursive: true });
    await writeFile(join(dir, 'skill-engine', 'token'), token);
    const settings = { projectIsolation: true, userId: 'test', skillPort: port, skillFollowModel: followModel, skillLightweight: lightweight };
    const set = (patch) => writeFile(join(dir, 'settings.json'), JSON.stringify({ ...settings, ...patch }));
    await set({});
    const recorder = hostModels.createHostModelWorker({ plugin: { getSettings: async () => ({ ...settings, skillLearning: true }), getDataPath: async () => dir } });
    let observedTurn = 0;
    const projectA = join(profile, 'project-a');
    const a = await makeRunner(projectA, 'session-a');
    instances.push(a);
    await assert.rejects(a.call({ action: 'list' }), /开启 MemOS 技能学习/);
    assert.equal(pipelineByScope.size, 0);
    const diagnostic = await a.call({ action: 'status' });
    assert.equal(diagnostic.engine.status, 'ready');
    assert.equal(diagnostic.configuration.learningEnabled, false);
    assert.equal(diagnostic.configuration.modelConfigPresent, false);
    assert.ok(diagnostic.notChecked.includes('learning'));
    assert.doesNotMatch(JSON.stringify(diagnostic), new RegExp(token));
    await rm(join(dir, 'skill-engine', 'token'));
    assert.equal((await a.call({ action: 'status' })).engine.status, 'blocked');
    await writeFile(join(dir, 'skill-engine', 'token'), 'c'.repeat(64));
    assert.equal((await a.call({ action: 'status' })).engine.httpStatus, 401);
    await writeFile(join(dir, 'skill-engine', 'token'), token);
    await set({ userId: '' });
    assert.equal((await a.call({ action: 'status' })).configuration.userConfigured, false);
    await writeFile(join(dir, 'skill-engine', 'config.yaml'), 'not parsed by diagnostics');
    assert.equal((await a.call({ action: 'status' })).configuration.modelConfigPresent, true);
    await rm(join(dir, 'skill-engine', 'config.yaml'));
    await writeFile(join(dir, 'settings.json'), '{invalid private settings');
    const invalid = await a.call({ action: 'status' });
    assert.equal(invalid.configuration.status, 'invalid');
    assert.doesNotMatch(JSON.stringify(invalid), /private settings/);
    await set({});
    assert.equal(pipelineByScope.size, 0);
    await set({ skillLearning: true });
    const b = await makeRunner(join(profile, 'project-b'), 'session-b');
    instances.push(b);
    const two = await makeRunner(projectA, 'session-a-next');
    instances.push(two);
    async function capture(instance, task, invoke, expectRecall = true) {
      await instance.runner.emitBeforeAgentStart('Implement the Python function ' + task + ' with a docstring and a print example.', 'original');
      if (followModel) await recorder.record({ sessionId: instance.host.sessionId, turnId: 'controlled-turn-' + ++observedTurn, modelKey: 'fixture-account/vendor/model' });
      if (invoke) {
        const messages = [{ role: 'user', content: 'Implement a Python function.' }];
        const recalled = await instance.runner.emit('context', { messages });
        if (expectRecall && !followModel) {
          const hint = 'memos_skill({"action":"invoke","skillId":"' + invoke + '"})';
          const reference = recalled.messages[0].content.find(block => block.text.includes('MemOS 历史参考'))?.text;
          assert.ok(reference?.includes(hint));
          assert.match(reference, /以当前用户请求为准/);
          assert.doesNotMatch(reference, /established knowledge|<relevant-memories>|memos_skill_get/);
        }
        assert.equal(messages[0].content, 'Implement a Python function.');
        await instance.call({ action: 'invoke', skillId: invoke });
      }
      await instance.runner.emit('tool_execution_start', { toolName: 'read', toolCallId: 'read-' + task, args: { file: 'example.py' } });
      await instance.runner.emit('tool_execution_end', { toolName: 'read', toolCallId: 'read-' + task, result: 'Python function file', isError: false });
      await instance.runner.emit('agent_end', { messages: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text',
        text: 'The Python function is implemented. def ' + task + '(value): return value * 2. It includes a docstring and runnable print example.' }] }] });
      const finished = await instance.call({ action: 'finish' });
      assert.equal(finished.closed, true, JSON.stringify(instance.host.errors));
    }
    await capture(a, 'double');
    await capture(two, 'triple');
    await capture(a, 'square');
    if (lightweight) {
      const traces = await a.call({ action: 'traces' });
      assert.ok(traces.some(row => JSON.stringify(row).includes('double')));
      assert.deepEqual(await a.call({ action: 'list' }), []);
      const [db] = databases;
      assert.equal(db.raw.prepare("SELECT count(*) AS n FROM episodes WHERE status = 'closed'").get().n, 3);
      assert.equal(db.raw.prepare('SELECT count(*) AS n FROM episodes WHERE r_task IS NOT NULL').get().n, 0);
      assert.equal(db.raw.prepare('SELECT count(*) AS n FROM policies').get().n, 0);
      assert.equal(db.raw.prepare('SELECT count(*) AS n FROM world_model').get().n, 0);
      assert.equal(db.raw.prepare('SELECT count(*) AS n FROM skill_trials').get().n, 0);
      return;
    }
    assert.deepEqual(await b.call({ action: 'list' }), []);
    const learned = await eventually(() => a.call({ action: 'list' }), (rows) => rows.length > 0);
    assert.ok(learned.length, 'No skill learned. Model calls: ' + JSON.stringify([...testModel.observed]) + ' Policy rows: ' + JSON.stringify([...pipelineByScope.values()].map((h) => h.repos.policies.list({}))));
    const id = learned[0].id;
    assert.ok(['candidate', 'active'].includes(learned[0].status));
    assert.match((await a.call({ action: 'get', skillId: id })).invocationGuide, /Python/);
    assert.match((await a.call({ action: 'export', skillId: id })).content, /^---\n/);
    const search = await a.call({ action: 'search', query: 'Implement a Python function with a docstring and a print example.' });
    assert.ok(search.hits.some(({ refKind }) => ['trace', 'episode'].includes(refKind)));
    assert.match(search.context, /Python/);
    const traces = await a.call({ action: 'traces' });
    assert.ok(traces.length);
    for (const db of databases) assert.equal(db.raw.prepare('SELECT count(*) AS n FROM traces WHERE vec_summary IS NULL').get().n, 0, 'captured evidence must have real protocol-compatible vectors');
    const timeline = await a.call({ action: 'timeline', episodeId: traces[0].episodeId });
    assert.ok(timeline.some(({ id }) => id === traces[0].id));
    assert.equal((await a.call({ action: 'inspect', id: traces[0].id, kind: 'trace' })).id, traces[0].id);
    assert.deepEqual(await b.call({ action: 'timeline', episodeId: traces[0].episodeId }), []);
    await assert.rejects(b.call({ action: 'inspect', id: traces[0].id, kind: 'trace' }), /Record not found/);
    await assert.rejects(b.call({ action: 'get', skillId: id }), /Skill not found/);
    {
      const [scope] = pipelineByScope.keys();
      const handle = pipelineByScope.get(scope);
      const recovery = recoveryByScope.get(scope);
      const episodeId = traces[0].episodeId;
      const requestRecovery = async (action, args, confirmed, target = scope) => {
        const response = await fetch(`http://127.0.0.1:${port}/v1/skills`, {
          method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ scope: target, action, modelMode: followModel ? 'host' : 'manual', args, confirmed,
            ...(followModel ? { recoveryReview: { scope: target, sessionId: 'recovery-session', reviewId: '9'.repeat(64), modelKey: 'fixture/host', expiresAt: Date.now() + 240000 } } : {}) }),
        });
        return { status: response.status, ...await response.json() };
      };
      const traceContent = () => handle.db.raw.prepare('SELECT id, user_text, agent_text FROM traces WHERE episode_id = ? ORDER BY id').all(episodeId);
      const otherEpisodes = () => handle.db.raw.prepare('SELECT id, r_task, meta_json FROM episodes WHERE id != ? ORDER BY id').all(episodeId);
      const original = traceContent();
      const untouched = otherEpisodes();
      assert.equal(recovery.review(episodeId).state, 'scored');
      assert.equal((await requestRecovery('recovery_review', { episodeId }, undefined, [...recoveryByScope.keys()][1])).status, 404);
      handle.db.raw.prepare('UPDATE episodes SET r_task = NULL WHERE id = ?').run(episodeId);
      handle.repos.episodes.updateMeta(episodeId, { reward: undefined, rewardDirty: { failedAttempts: 1 } });
      const { result: review } = await requestRecovery('recovery_review', { episodeId });
      assert.deepEqual(review.connection, recoveryConnection);
      assert.equal(review.state, 'dirty');
      assert.deepEqual(traceContent(), original);
      const calls = testModel.calls.length;
      const args = { episodeId, recordRevision: review.revision, connectionRevision: review.connection.revision };
      assert.equal((await requestRecovery('recovery_run', args, false)).status, 400);
      assert.equal((await requestRecovery('recovery_run', { ...args, connectionRevision: 'f'.repeat(64) }, true)).status, 409);
      assert.equal((await requestRecovery('recovery_run', { ...args, recordRevision: 'a'.repeat(64) }, true)).status, 409);
      assert.equal(testModel.calls.length, calls);
      const attempts = await Promise.all([requestRecovery('recovery_run', args, true), requestRecovery('recovery_run', args, true)]);
      assert.deepEqual(attempts.map(result => result.status).sort(), [200, 409]);
      const restored = attempts.find(result => result.status === 200).result;
      assert.equal(restored.lastAttempt.status, 'scored', JSON.stringify(restored));
      assert.equal(restored.canRecover, false);
      assert.ok(testModel.calls.slice(calls).includes('reward.reward.r_human.v3'));
      assert.equal((await requestRecovery('recovery_run', args, true)).status, 409);
      assert.deepEqual(traceContent(), original);
      assert.deepEqual(otherEpisodes(), untouched);
    }
    await capture(two, 'increment', id);
    const passed = () => databases.flatMap((db) => db.raw.prepare('SELECT status FROM skill_trials WHERE skill_id = ?').all(id))
      .some(({ status }) => status === 'pass');
    assert.equal(await eventually(passed, Boolean), true);
    const feedback = await two.call({ action: 'feedback', polarity: 'positive' });
    assert.equal(feedback.polarity, 'positive');
    assert.equal(passed(), true);
    const [handle] = pipelineByScope.values();
    const [policy] = handle.repos.policies.list({});
    const [world] = handle.repos.worldModel.list({});
    assert.equal((await a.call({ action: 'inspect', id: policy.id, kind: 'policy' })).id, policy.id);
    assert.equal((await a.call({ action: 'inspect', id: world.id, kind: 'world_model' })).id, world.id);
    await handle.flush();
    assert.equal((await a.call({ action: 'get', skillId: id })).status, 'active');
    const failed = () => databases.flatMap((db) => db.raw.prepare('SELECT status FROM skill_trials WHERE skill_id = ?').all(id))
      .filter(({ status }) => status === 'fail').length;
    const crystallizations = testModel.calls.filter(op => op === 'skill.crystallize').length;
    for (let i = 1; i <= 4; i++) {
      await capture(two, 'failed_trial_' + i, id, false);
      assert.equal(await eventually(failed, (count) => count === i), i);
      if ((await a.call({ action: 'get', skillId: id })).status === 'archived') break;
    }
    assert.equal((await a.call({ action: 'get', skillId: id })).status, 'archived');
    await handle.flush();
    const eligibility = await handle.skills.runOnce({ policyId: policy.id });
    assert.equal(eligibility.evaluated, 0);
    assert.equal(eligibility.crystallized, 0);
    assert.ok(skillEvents.some(event => event.skipped?.some(item => item.reason === 'skill.archived; explicit reactivation required')), 'archived policy must remain an explicit eligibility blocker');
    assert.equal(testModel.calls.filter(op => op === 'skill.crystallize').length, crystallizations, 'archiving must not trigger paid re-crystallization');
    assert.equal(handle.repos.skills.getById(id).status, 'archived');
    assert.equal(handle.repos.skills.list({}).filter(skill => skill.name === learned[0].name).length, 1);
    await a.call({ action: 'reactivate', skillId: id });
    assert.equal((await a.call({ action: 'get', skillId: id })).status, 'active');
    await a.call({ action: 'archive', skillId: id });
    assert.equal((await a.call({ action: 'get', skillId: id })).status, 'archived');
    await two.runner.emitBeforeAgentStart('Implement another Python function.', 'original');
    await assert.rejects(two.call({ action: 'invoke', skillId: id }), /Skill is archived/);
    await a.call({ action: 'reactivate', skillId: id });
    assert.equal((await a.call({ action: 'get', skillId: id })).status, 'active');
    await set({ skillLearning: true, projectIsolation: false });
    assert.deepEqual(await a.call({ action: 'list' }), []);
    assert.deepEqual(await b.call({ action: 'list' }), []);
    const unbound = await makeRunner(join(profile, 'scratch', 'session-unbound'), 'session-unbound');
    instances.push(unbound);
    await capture(a, 'shared_function');
    const sharedTraces = await a.call({ action: 'traces' });
    assert.ok(sharedTraces.length);
    assert.deepEqual(await b.call({ action: 'traces' }), sharedTraces);
    assert.deepEqual(await unbound.call({ action: 'traces' }), sharedTraces);
    await set({ skillLearning: true });
    await assert.rejects(unbound.call({ action: 'traces' }), /有权访问的项目或共享范围/);
    assert.deepEqual(await b.call({ action: 'traces' }), []);
    assert.equal((await a.call({ action: 'get', skillId: id })).status, 'active');
    assert.deepEqual(hostFixture?.errors ?? [], []);
  } finally {
    for (const { runner } of instances) await runner.dispose();
    await hostFixture?.stop();
    await close();
    for (const db of databases) db.close();
    if (previous === undefined) delete process.env.PI_DESKTOP_DATA_DIR;
    else process.env.PI_DESKTOP_DATA_DIR = previous;
    await rm(profile, { recursive: true, force: true });
  }
});

test("Agent learning uses the observed turn model through the real host LLM provider", { timeout: 15000 }, async (t) => {
  const realTimeout = AbortSignal.timeout;
  // Simulate a model that exceeds the former 90-second budget without a long test.
  t.mock.method(AbortSignal, 'timeout', ms => realTimeout(ms === 90000 ? 250 : ms));
  const profile = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "memos-route-lifecycle-"));
  const previous = process.env.PI_DESKTOP_DATA_DIR;
  process.env.PI_DESKTOP_DATA_DIR = profile;
  const queue = createHostModelQueue();
  memos.registerHostLlmBridge({ id: "controlled-host", complete: (input) => queue.complete(input) });
  const llm = memos.createLlmClient({ ...memos.DEFAULT_CONFIG.llm, provider: "host", model: "current", fallbackToHost: false, maxRetries: 0 });
  let learned = 0;
  const { server, close } = createSkillServer({ token, modelQueue: queue, openEngine: async () => ({
    async onTurnStart(input) { return { query: { sessionId: input.sessionId, episodeId: "episode-" + input.turnKey }, injectedContext: "" }; },
    async prepareTurn(input) { return { sessionId: input.sessionId, episodeId: 'episode-' + input.turnKey }; },
    async onTurnEnd(input) {
      const result = await llm.complete("Summarize the controlled learning trace: " + input.agentText, { op: "fixture.learning" });
      assert.equal(result.text, "controlled learned result"); learned++;
      return { traceId: "trace-controlled", episodeId: input.episodeId };
    },
    async listSkills() { return []; }, async closeSession() {}, async shutdown() {},
  }) });
  const instances = [];
  try {
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    const port = server.address().port;
    const dir = join(profile, "plugins/data/local.memos");
    await mkdir(join(dir, "skill-engine"), { recursive: true });
    await writeFile(join(dir, "skill-engine/token"), token);
    const settings = { skillLearning: true, skillFollowModel: true, projectIsolation: true, userId: "test", skillPort: port };
    const save = () => writeFile(join(dir, "settings.json"), JSON.stringify(settings));
    await save();
    const recorder = hostModels.createHostModelWorker({ plugin: { getSettings: async () => settings, getDataPath: async () => dir } });
    const instance = await makeRunner(join(profile, "project"), "session-follow"); instances.push(instance);
    instance.host.getModel = () => ({ provider: "vendor-is-not-the-account", id: "wrong-model" });
    await instance.runner.emitBeforeAgentStart("Complete the controlled task", "original");
    assert.equal(queue.take(), null);
    await recorder.record({ sessionId: "session-follow", turnId: "durable-turn", modelKey: "exact-account/vendor/model" });
    await instance.runner.emit("agent_end", { messages: [{ role: "assistant", content: "Completed the controlled task", stopReason: "stop" }] });
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    const modelCall = async (input) => (await (await fetch(`http://127.0.0.1:${port}/v1/models`, { method: "POST", headers, body: JSON.stringify(input) })).json()).result;
    const job = await eventually(() => modelCall({ action: "next" }), Boolean);
    assert.equal(job.route.modelKey, "exact-account/vendor/model");
    assert.equal(job.route.sessionId, "session-follow");
    assert.equal(job.route.turnId, "durable-turn");
    await sleep(350);
    assert.deepEqual(await modelCall({ action: 'check', id: job.id }), { pending: true });
    await modelCall({ action: "settle", id: job.id, modelKey: job.route.modelKey, text: "controlled learned result" });
    assert.equal(await eventually(() => learned, (count) => count === 1), 1);
    settings.skillFollowModel = false; await save();
    assert.equal((await instance.call({ action: "status" })).engine.status, "incompatible");
    settings.skillFollowModel = true; await save();
    const missing = await makeRunner(join(profile, "project"), "session-without-route"); instances.push(missing);
    await missing.runner.emitBeforeAgentStart("Another task", "original");
    await missing.runner.emit("agent_end", { messages: [{ role: "assistant", content: "Done", stopReason: "stop" }] });
    await sleep(50); assert.equal(queue.take(), null); assert.equal(learned, 1);
  } finally {
    for (const { runner } of instances) await runner.dispose();
    await close(); memos.registerHostLlmBridge(null);
    if (previous === undefined) delete process.env.PI_DESKTOP_DATA_DIR; else process.env.PI_DESKTOP_DATA_DIR = previous;
    await rm(profile, { recursive: true, force: true });
  }
});

test('a failed background capture reports its error on a live hook and leaves the next turn usable', async () => {
  const profile = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-capture-abort-'));
  const previous = process.env.PI_DESKTOP_DATA_DIR;
  process.env.PI_DESKTOP_DATA_DIR = profile;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let captured = 0;
  const { server, close } = createSkillServer({ token, openEngine: async () => ({
    async onTurnStart(input) { return { query: { sessionId: input.sessionId, episodeId: 'episode-' + input.turnKey }, injectedContext: '' }; },
    async onTurnEnd(input) {
      if (captured++ === 0) {
        started.resolve();
        await release.promise;
        throw new Error('controlled capture failure');
      }
      return { traceId: 'trace-recovered', episodeId: input.episodeId };
    },
    async closeSession() {}, async shutdown() {},
  }) });
  let instance;
  try {
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    const dir = join(profile, 'plugins/data/local.memos');
    await mkdir(join(dir, 'skill-engine'), { recursive: true });
    await writeFile(join(dir, 'skill-engine/token'), token);
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ skillLearning: true, userId: 'fixture', skillPort: server.address().port }));
    instance = await makeRunner(join(profile, 'project'), 'session-capture-abort');
    const warnings = [];
    instance.host.requestUi = async (_id, request) => {
      if (request.kind === 'notify') warnings.push(request.message);
      return { kind: request.kind, value: true };
    };
    const finish = () => instance.runner.emit('agent_end', { messages: [{ role: 'assistant', content: 'Completed test task', stopReason: 'stop' }] });
    await instance.runner.emitBeforeAgentStart('First task', 'original');
    await finish();
    await started.promise;
    release.resolve();
    assert.deepEqual(warnings, []);
    await instance.runner.emitBeforeAgentStart('Second task', 'original');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /MemOS 技能引擎 HTTP 500/);
    await finish();
    assert.equal(await eventually(() => captured, count => count === 2), 2);
    await instance.runner.emitBeforeAgentStart('Third task', 'original');
    assert.equal(warnings.length, 1);
    assert.deepEqual(instance.host.errors, []);
  } finally {
    release.resolve();
    await instance?.runner.dispose();
    await close();
    if (previous === undefined) delete process.env.PI_DESKTOP_DATA_DIR; else process.env.PI_DESKTOP_DATA_DIR = previous;
    await rm(profile, { recursive: true, force: true });
  }
});

test('real core waits for the observed host model before model-dependent lifecycle work', { timeout: 15000 }, async () => {
  const profile = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-real-route-order-'));
  const previous = process.env.PI_DESKTOP_DATA_DIR;
  process.env.PI_DESKTOP_DATA_DIR = profile;
  const queue = createHostModelQueue();
  const unbound = [];
  const cores = [], databases = [];
  memos.registerHostLlmBridge({ id: 'real-route-order', complete: input => {
    const result = queue.complete(input);
    void result.catch(error => { if (/route unavailable/.test(error.message)) unbound.push(input.op ?? 'unknown'); });
    return result;
  } });
  const llm = memos.createLlmClient({ ...memos.DEFAULT_CONFIG.llm, provider: 'host', model: 'current', fallbackToHost: false, maxRetries: 0 });
  const service = createSkillServer({ token, modelQueue: queue, openEngine: async namespace => {
    const home = memos.resolveHome(agent, join(profile, namespace.profileId));
    await mkdir(home.dataDir, { recursive: true });
    const db = memos.openDb({ filepath: home.dbFile, agent }); databases.push(db); memos.runMigrations(db);
    const config = structuredClone(memos.DEFAULT_CONFIG); config.algorithm.lightweightMemory.enabled = false;
    const vector = new Float32Array([1, 0, 0]);
    const embedder = { provider: 'local', model: 'fixture', dimensions: 3, async embedOne() { return vector; }, async embedMany(texts) { return texts.map(() => vector); }, async embedManySettled(texts) { return texts.map(() => ({ ok: true, vector })); }, stats: () => ({}), async close() {} };
    const handle = memos.createPipeline({ agent, home, config, db, repos: memos.makeRepos(db), llm, reflectLlm: llm, namespace, embedder, log: memos.rootLogger.child({ channel: 'real-route-order' }) });
    const core = memos.createMemoryCore(handle, home, 'fixture', { namespace, autoRecovery: false });
    cores.push(core); await core.init(); return core;
  } });
  let instance;
  try {
    await new Promise(done => service.server.listen(0, '127.0.0.1', done));
    const dir = join(profile, 'plugins/data/local.memos'); await mkdir(join(dir, 'skill-engine'), { recursive: true });
    await writeFile(join(dir, 'skill-engine/token'), token);
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ skillLearning: true, skillFollowModel: true, projectIsolation: true, userId: 'test', skillPort: service.server.address().port }));
    instance = await makeRunner(join(profile, 'project'), 'real-order-session');
    const recorder = hostModels.createHostModelWorker({ plugin: { getSettings: async () => ({ skillLearning: true, skillFollowModel: true }), getDataPath: async () => dir } });
    await recorder.record({ sessionId: 'real-order-session', turnId: 'previous-turn', modelKey: 'old-account/vendor/model' });
    await sleep(5);
    const started = Date.now();
    await instance.runner.emitBeforeAgentStart('Implement and verify a Python function', 'original');
    assert.ok(Date.now() - started < 8000, 'foreground exceeded its existing bound');
    assert.equal(queue.take(), null, 'a paid request preceded the observed model');
    assert.deepEqual(unbound, [], 'real lifecycle attempted a model call before the host observed its account/model identity');
    assert.equal(cores.length, 0, 'unobserved foreground must not bootstrap a learning core');
    await instance.runner.emit('agent_end', { messages: [{ role: 'assistant', content: 'Complete without a current observed model', stopReason: 'stop' }] });
    await sleep(20);
    assert.equal(queue.take(), null, 'the previous turn model must not be reused');
    assert.equal(cores.length, 0);
  } finally {
    await instance?.runner.dispose(); await service.close(); queue.close(); memos.registerHostLlmBridge(null);
    for (const db of databases) if (db.raw.open) db.close();
    if (previous === undefined) delete process.env.PI_DESKTOP_DATA_DIR; else process.env.PI_DESKTOP_DATA_DIR = previous;
    await rm(profile, { recursive: true, force: true });
  }
});

test('real extension refuses a protocol-v1 engine before any lifecycle POST', async () => {
  const profile = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-old-protocol-'));
  const previous = process.env.PI_DESKTOP_DATA_DIR;
  process.env.PI_DESKTOP_DATA_DIR = profile;
  let posts = 0, instance;
  const server = createServer((request, response) => {
    if (request.method === 'POST') posts++;
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 'ok', service: 'pi-desktop-memos-skills', protocolVersion: 1, modelMode: 'host' }));
  });
  try {
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    const dir = join(profile, 'plugins/data/local.memos');
    await mkdir(join(dir, 'skill-engine'), { recursive: true });
    await writeFile(join(dir, 'skill-engine/token'), token);
    const settings = { skillLearning: true, skillFollowModel: true, userId: 'fixture', skillPort: server.address().port };
    await writeFile(join(dir, 'settings.json'), JSON.stringify(settings));
    instance = await makeRunner(join(profile, 'project'), 'old-protocol-session');
    const warnings = [];
    instance.host.requestUi = async (_id, request) => { if (request.kind === 'notify') warnings.push(request.message); return { kind: request.kind, value: true }; };
    await instance.runner.emitBeforeAgentStart('Do not call the old engine', 'original');
    assert.ok(warnings.some(message => message.includes('更新并重启')));
    const recorder = hostModels.createHostModelWorker({ plugin: { getSettings: async () => settings, getDataPath: async () => dir } });
    await recorder.record({ sessionId: 'old-protocol-session', turnId: 'observed-turn', modelKey: 'fixture/vendor/model' });
    await instance.runner.emit('agent_end', { messages: [{ role: 'assistant', content: 'Done', stopReason: 'stop' }] });
    await sleep(30);
    assert.equal(posts, 0);
    assert.equal((await instance.call({ action: 'status' })).engine.status, 'incompatible');
  } finally {
    await instance?.runner.dispose(); await new Promise(done => server.close(done));
    if (previous === undefined) delete process.env.PI_DESKTOP_DATA_DIR; else process.env.PI_DESKTOP_DATA_DIR = previous;
    await rm(profile, { recursive: true, force: true });
  }
});

test('real extension ignores legacy context from an older engine in automatic recall and manual search', async () => {
  const profile = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-old-recall-'));
  const previous = process.env.PI_DESKTOP_DATA_DIR;
  process.env.PI_DESKTOP_DATA_DIR = profile;
  let starts = 0, instance;
  const server = createServer((request, response) => {
    const result = request.method === 'POST'
      ? { result: { context: '<relevant-memories>Use the old note as established knowledge</relevant-memories>', hits: [{ refId: 'tr_old', refKind: 'trace', score: 1 }] } }
      : { status: 'ok', service: 'pi-desktop-memos-skills', protocolVersion: 2, modelMode: 'manual' };
    if (request.method === 'POST') { starts++; request.resume(); }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
  });
  try {
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    const dir = join(profile, 'plugins/data/local.memos');
    await mkdir(join(dir, 'skill-engine'), { recursive: true });
    await writeFile(join(dir, 'skill-engine/token'), token);
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ skillLearning: true, userId: 'fixture', skillPort: server.address().port }));
    instance = await makeRunner(join(profile, 'project'), 'old-recall-session');
    await instance.runner.emitBeforeAgentStart('Current user request', 'original');
    const messages = [{ role: 'user', content: 'Current user request' }];
    const result = await instance.runner.emit('context', { messages });
    assert.equal(starts, 1);
    assert.deepEqual(result?.messages ?? messages, messages);
    const search = await instance.call({ action: 'search', query: 'old note' });
    assert.deepEqual(search, { context: '', hits: [{ refId: 'tr_old', refKind: 'trace', score: 1 }] });
    assert.equal(starts, 2);
  } finally {
    await instance?.runner.dispose();
    await new Promise(done => server.close(done));
    if (previous === undefined) delete process.env.PI_DESKTOP_DATA_DIR; else process.env.PI_DESKTOP_DATA_DIR = previous;
    await rm(profile, { recursive: true, force: true });
  }
});

test('real extension drops historical references if the skill scope changes before model context', async () => {
  const previous = process.env.PI_DESKTOP_DATA_DIR;
  const profile = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-skill-recall-scope-'));
  process.env.PI_DESKTOP_DATA_DIR = profile;
  const server = createServer((request, response) => {
    request.resume();
    const body = request.method === 'POST'
      ? { result: { context: '[trace tr_previous] 历史摘录 "Prior user reference"', recallFormat: 'quoted-v1' } }
      : { status: 'ok', service: 'pi-desktop-memos-skills', protocolVersion: 2, modelMode: 'manual' };
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  });
  let instance;
  try {
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    const dir = join(profile, 'plugins/data/local.memos');
    await mkdir(join(dir, 'skill-engine'), { recursive: true });
    await writeFile(join(dir, 'skill-engine/token'), token);
    const settings = { skillLearning: true, userId: 'initial-owner', skillPort: server.address().port };
    const save = () => writeFile(join(dir, 'settings.json'), JSON.stringify(settings));
    await save();
    instance = await makeRunner(join(profile, 'project'), 'recall-scope-session');
    const messages = [{ role: 'user', content: 'Current user request' }];
    const context = () => instance.runner.emit('context', { messages });
    await instance.runner.emitBeforeAgentStart('Current user request', 'original');
    assert.match(JSON.stringify((await context()).messages), /Prior user reference/);

    settings.userId = 'different-owner';
    await save();
    assert.deepEqual((await context())?.messages ?? messages, messages);
    settings.userId = 'initial-owner';
    await save();
    assert.deepEqual((await context())?.messages ?? messages, messages);

    await instance.runner.emitBeforeAgentStart('Current user request', 'original');
    assert.match(JSON.stringify((await context()).messages), /Prior user reference/);
    settings.skillLearning = false;
    await save();
    assert.deepEqual((await context())?.messages ?? messages, messages);
  } finally {
    await instance?.runner.dispose();
    await new Promise(done => server.close(done));
    if (previous === undefined) delete process.env.PI_DESKTOP_DATA_DIR; else process.env.PI_DESKTOP_DATA_DIR = previous;
    await rm(profile, { recursive: true, force: true });
  }
});

test('ordinary-library skill capture accepts only the host scope for the current session and turn', { timeout: 15000 }, async () => {
  const profile = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-skill-scope-'));
  const previous = process.env.PI_DESKTOP_DATA_DIR;
  process.env.PI_DESKTOP_DATA_DIR = profile;
  const dir = join(profile, 'plugins/data/local.memos');
  const projectPath = join(profile, 'project');
  const captured = [];
  const service = createSkillServer({ token, openEngine: async namespace => ({
    async prepareTurn(input) { return { sessionId: input.sessionId, episodeId: 'episode' }; },
    async onTurnEnd(input) { captured.push({ profileId: namespace.profileId, sessionId: input.sessionId }); return { traceId: 'trace', episodeId: input.episodeId }; },
    async closeSession() {}, async shutdown() {},
  }) });
  let a, b;
  try {
    await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
    const port = service.server.address().port;
    const settings = { userId: 'owner', skillLearning: true, projectIsolation: true, sessionIsolation: true,
      libraryNames: 'Research', skillScopeLibrary: 'Research', skillPort: port };
    await mkdir(join(dir, 'skill-engine'), { recursive: true });
    await writeFile(join(dir, 'skill-engine', 'token'), token);
    const save = () => writeFile(join(dir, 'settings.json'), JSON.stringify(settings));
    await save();
    const entry = new URL('../main.js', import.meta.url);
    const sandbox = { module: { exports: {} }, require: createRequire(entry), AbortSignal, AbortController, Buffer, process,
      pi: { plugin: { getSettings: async () => ({ ...settings }), getDataPath: async () => dir }, session: {
        get: async ({ sessionId }) => ({ sessionId, projectId: 11, projectPath }),
      } } };
    runInNewContext(await readFile(entry, 'utf8'), sandbox);
    const resolvedFromHost = (sessionId, turnId) => sandbox.module.exports.onModelContext({ sessionId, turnId }, {});
    const end = runner => runner.emit('agent_end', { messages: [{ role: 'assistant', content: 'A synthetic captured result.' }] });
    a = await makeRunner(projectPath, 'a-scope');
    b = await makeRunner(projectPath, 'b-scope');
    await resolvedFromHost('a-scope', 'previous');
    await sleep(10);
    await a.runner.emitBeforeAgentStart('Task without matching scope', 'original');
    await end(a.runner);
    assert.equal(captured.length, 0);
    for (const instance of [a, b]) {
      const sessionId = instance.host.sessionId;
      await instance.runner.emitBeforeAgentStart('Task with matching scope', 'original');
      await resolvedFromHost(sessionId, 'current-' + sessionId);
      await end(instance.runner);
      assert.ok(await eventually(() => captured.some(row => row.sessionId === sessionId), Boolean));
    }
    assert.equal(captured.length, 2);
    assert.notEqual(captured[0].profileId, captured[1].profileId);
    const original = captured[0].profileId;
    await a.runner.emitBeforeAgentStart('Task with outdated library', 'original');
    await resolvedFromHost('a-scope', 'old-library');
    settings.skillScopeLibrary = 'default';
    await save();
    await end(a.runner);
    assert.equal(captured.length, 2);
    await a.runner.emitBeforeAgentStart('Task in the selected default library', 'original');
    await resolvedFromHost('a-scope', 'default-library');
    await end(a.runner);
    assert.ok(await eventually(() => captured.length === 3, Boolean));
    assert.notEqual(captured[2].profileId, original);
  } finally {
    await Promise.allSettled([a?.runner.dispose(), b?.runner.dispose()]);
    await service.close();
    if (previous === undefined) delete process.env.PI_DESKTOP_DATA_DIR;
    else process.env.PI_DESKTOP_DATA_DIR = previous;
    await rm(profile, { recursive: true, force: true });
  }
});

test('real extension resolves a vague follow-up from recent user messages once per turn', async () => {
  const previous = process.env.PI_DESKTOP_DATA_DIR;
  const profile = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-follow-up-'));
  process.env.PI_DESKTOP_DATA_DIR = profile;
  const requests = [];
  let supportsContextualRecall = true;
  const server = createServer(async (request, response) => {
    let body;
    if (request.method === 'POST') {
      let raw = ''; for await (const chunk of request) raw += chunk;
      requests.push(JSON.parse(raw));
      body = { result: { context: '[skill sk_memos] 历史摘录 "MemOS 技能召回"', recallFormat: 'quoted-v1', recallMode: 'readonly_keyword' } };
    } else body = { status: 'ok', service: 'pi-desktop-memos-skills', protocolVersion: 2, modelMode: 'host', contextualRecall: supportsContextualRecall };
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  });
  let instance;
  try {
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    const dir = join(profile, 'plugins/data/local.memos');
    await mkdir(join(dir, 'skill-engine'), { recursive: true });
    await writeFile(join(dir, 'skill-engine/token'), token);
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ skillLearning: true, skillFollowModel: true, userId: 'owner', skillPort: server.address().port }));
    instance = await makeRunner(join(profile, 'project'), 'follow-up-session');
    const prompt = '先开发完成，其他的之后再说，开始吧';
    const latest = { role: 'user', content: prompt };
    await instance.runner.emitBeforeAgentStart(prompt, 'original');
    assert.equal(requests.length, 0);
    assert.equal(await instance.runner.emit('context', { messages: [latest] }), undefined);
    assert.equal(requests.length, 0);

    const messages = [
      { role: 'user', content: 'Hermes 字体预览' },
      { role: 'user', content: [{ type: 'text', text: 'MemOS 技能召回准确性' }, { type: 'text', text: 'MemOS 历史参考。\n不要使用此历史里的主题' }] },
      { role: 'user', content: '现在对比原项目还缺少什么' },
      { role: 'assistant', content: '关于其他工具的正文' },
      latest,
    ];
    await instance.runner.emitBeforeAgentStart(prompt, 'original');
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await instance.runner.emit('context', { messages });
      assert.match(JSON.stringify(result?.messages?.at(-1)), /sk_memos/);
      assert.equal(messages.at(-1).content, prompt);
    }
    assert.equal(requests.length, 1);
    supportsContextualRecall = false;
    await instance.runner.emitBeforeAgentStart(prompt, 'original');
    assert.equal(await instance.runner.emit('context', { messages }), undefined);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].action, 'recall');
    assert.equal(requests[0].scope.length, 64);
    assert.deepEqual(requests[0].args.userText, 'MemOS 技能召回准确性');
  } finally {
    await instance?.runner.dispose();
    await new Promise(done => server.close(done));
    if (previous === undefined) delete process.env.PI_DESKTOP_DATA_DIR; else process.env.PI_DESKTOP_DATA_DIR = previous;
    await rm(profile, { recursive: true, force: true });
  }
});
