import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import sharing from '../skill-sharing.cjs';
import { createSkillServer } from '../skill-engine.mjs';

const { portableSkill, makeImportedSkill } = sharing;
const namespace = { agentKind: 'pi-desktop', profileId: 'a'.repeat(64) };
const content = {
  name: 'Portable procedure', invocationGuide: 'Read the input.\n\tVerify the result.',
  decisionGuidance: { preference: ['Prefer a small change.'], antiPattern: ['Avoid unrelated edits.'] },
};
const source = {
  endpoint: 'https://hub.example.test/base', hubInstanceId: 'instance-1', hubSkillId: 'hub:skill-1',
  sourceSkillId: 'local_skill-1', publisherId: 'publisher-1', version: 7,
};
const pull = () => structuredClone({ content, source });
const safeError = (error) => error instanceof Error && /^[\x20-\x7e]+$/.test(error.message);

function assertInitialSkill(dto, scope = namespace.profileId) {
  assert.equal(dto.ownerAgentKind, 'pi-desktop');
  assert.equal(dto.ownerProfileId, scope);
  assert.equal(dto.ownerWorkspaceId, null);
  assert.equal(dto.status, 'candidate');
  for (const key of ['support', 'gain', 'eta', 'trialsAttempted', 'trialsPassed', 'usageCount']) assert.equal(dto[key], 0, key);
  for (const key of ['sourcePolicyIds', 'sourceWorldModelIds', 'evidenceAnchors']) assert.deepEqual(dto[key], [], key);
  assert.equal(dto.lastUsedAt, null);
  assert.equal(dto.share, null);
  assert.equal(dto.version, 1);
  for (const key of ['procedureJson', 'vec', 'trials', 'credentials', 'source']) assert.equal(Object.hasOwn(dto, key), false, key);
}

test('portableSkill exports only trimmed public text without mutating the input', () => {
  assert.deepEqual(Object.keys(sharing).sort(), ['makeImportedSkill', 'portableSkill']);
  const input = {
    ...pull().content, name: '  Portable procedure  ', invocationGuide: '  Read  this.\r\n\tKeep spacing.  ',
    decisionGuidance: { preference: ['  Prefer  this.  '], antiPattern: [' Avoid that. '], private: 'discard' },
    id: 'private-id', procedureJson: { secret: 'discard' }, evidenceAnchors: ['private-trace'],
    ownerProfileId: 'foreign', trialsAttempted: 99, credentials: 'discard', vec: [1],
    largeUnknownField: 'x'.repeat(140000),
  };
  const before = structuredClone(input);
  assert.deepEqual(portableSkill(input), {
    name: 'Portable procedure', invocationGuide: 'Read  this.\r\n\tKeep spacing.',
    decisionGuidance: { preference: ['Prefer  this.'], antiPattern: ['Avoid that.'] },
  });
  assert.deepEqual(input, before);
  const minimal = { name: 'Name', invocationGuide: '' };
  assert.deepEqual(portableSkill(minimal).decisionGuidance, { preference: [], antiPattern: [] });
  assert.deepEqual(portableSkill({ ...minimal, decisionGuidance: { preference: ['Use this'] } }).decisionGuidance,
    { preference: ['Use this'], antiPattern: [] });
});

test('portableSkill enforces text, structure and array limits with safe English errors', () => {
  const invalid = [
    null, [], 'text', {}, { ...content, name: '' }, { ...content, name: '   ' },
    { ...content, name: 1 }, { ...content, name: 'x'.repeat(161) },
    { ...content, invocationGuide: undefined }, { ...content, invocationGuide: {} },
    { ...content, invocationGuide: 'x'.repeat(48001) },
    ...[null, [], 'text', 1].map((decisionGuidance) => ({ ...content, decisionGuidance })),
  ];
  for (const key of ['preference', 'antiPattern']) {
    for (const value of [null, {}, 'text', Array(1), Array(21).fill('x'), [null], [1], ['x'.repeat(1001)], ['bad\nline'], ['bad\ttab']]) {
      invalid.push({ ...content, decisionGuidance: { [key]: value } });
    }
  }
  for (const control of ['\0', '\b', '\u000b', '\u001b', '\u007f', '\u0085']) {
    invalid.push({ ...content, name: control + 'name' }, { ...content, invocationGuide: 'guide' + control });
    invalid.push({ ...content, decisionGuidance: { preference: [control + 'hint'] } });
  }
  invalid.push({ ...content, name: '\nname' }, { ...content, name: '\tname' });
  for (const input of invalid) assert.throws(() => portableSkill(input), safeError);
  const largest = portableSkill({
    name: 'n'.repeat(160), invocationGuide: 'g'.repeat(48000),
    decisionGuidance: { preference: Array(20).fill('p'.repeat(1000)), antiPattern: Array(20).fill('a'.repeat(1000)) },
  });
  assert.equal(largest.invocationGuide.length, 48000);
});

test('portableSkill measures the full normalized JSON in UTF-8 bytes', () => {
  const base = portableSkill({ name: 'Name', invocationGuide: '' });
  const remaining = 128 * 1024 - Buffer.byteLength(JSON.stringify(base), 'utf8');
  const invocationGuide = '中'.repeat(Math.floor(remaining / 3)) + 'x'.repeat(remaining % 3);
  const exact = portableSkill({ ...base, invocationGuide });
  assert.equal(Buffer.byteLength(JSON.stringify(exact), 'utf8'), 128 * 1024);
  assert.throws(() => portableSkill({ ...base, invocationGuide: invocationGuide + 'x' }), /too large/);
});

test('makeImportedSkill hashes normalized scope, source and content deterministically', () => {
  const dto = makeImportedSkill(pull(), namespace);
  const expected = 'hub-' + createHash('sha256').update(JSON.stringify([namespace.profileId, source, content])).digest('hex');
  assert.equal(dto.id, expected);
  const equivalent = pull();
  equivalent.source.endpoint = 'https://HUB.example.test:443/base///';
  equivalent.source.extra = 'discard';
  equivalent.content.name = '  ' + content.name + '  ';
  equivalent.content.invocationGuide += '  ';
  equivalent.content.id = 'discard';
  assert.equal(makeImportedSkill(equivalent, namespace).id, dto.id);
  assert.notEqual(makeImportedSkill(pull(), { ...namespace, profileId: 'b'.repeat(64) }).id, dto.id);
  for (const key of Object.keys(source)) {
    const changed = pull();
    changed.source[key] = key === 'version' ? 8 : source[key] + '-different';
    assert.notEqual(makeImportedSkill(changed, namespace).id, dto.id, key);
  }
  for (const key of ['name', 'invocationGuide']) {
    const changed = pull(); changed.content[key] += ' changed';
    assert.notEqual(makeImportedSkill(changed, namespace).id, dto.id, key);
  }
  for (const key of ['preference', 'antiPattern']) {
    const changed = pull(); changed.content.decisionGuidance[key].push('Another hint');
    assert.notEqual(makeImportedSkill(changed, namespace).id, dto.id, key);
  }
});

test('makeImportedSkill preserves guidance and provenance but resets foreign authority and evidence', () => {
  const input = pull();
  Object.assign(input.content, {
    id: 'foreign-id', ownerAgentKind: 'foreign', ownerProfileId: 'foreign', ownerWorkspaceId: 'foreign',
    status: 'active', support: 20, gain: 30, eta: 1, trialsAttempted: 40, trialsPassed: 40, usageCount: 80,
    sourcePolicyIds: ['foreign-policy'], sourceWorldModelIds: ['foreign-world'], evidenceAnchors: ['foreign-trace'],
    share: { origin: 'foreign' }, procedureJson: { private: 'discard' }, vec: [1, 2], version: 99,
    createdAt: 1, updatedAt: 2, lastUsedAt: 3,
  });
  const before = structuredClone(input);
  const started = Date.now();
  const dto = makeImportedSkill(input, { ...namespace, workspaceId: 'foreign' });
  assertInitialSkill(dto);
  assert.equal(dto.name, content.name + ' [Hub ' + dto.id.slice(4, 20) + ']');
  assert.ok(dto.invocationGuide.includes('Source title: ' + content.name));
  assert.equal(dto.invocationGuide, [
    content.invocationGuide,
    '## Decision guidance: preferences\n- Prefer a small change.',
    '## Decision guidance: anti-patterns\n- Avoid unrelated edits.',
    '## Hub source provenance\nSource title: Portable procedure\nOrigin URL: https://hub.example.test/base\nHub instance: instance-1\nHub skill ID: hub:skill-1\nSource skill ID: local_skill-1\nPublisher: publisher-1\nVersion: 7',
  ].join('\n\n'));
  assert.deepEqual(dto.decisionGuidance, content.decisionGuidance);
  assert.ok(dto.createdAt >= started && dto.createdAt <= Date.now());
  assert.equal(dto.createdAt, dto.updatedAt);
  assert.deepEqual(input, before);
  const minimal = makeImportedSkill({ content: { name: 'Name', invocationGuide: 'Guide' }, source }, namespace);
  assert.doesNotMatch(minimal.invocationGuide, /Decision guidance:/);
});

test('makeImportedSkill validates HTTPS source, identifiers, versions and destination namespace', () => {
  for (const endpoint of [undefined, 1, 'http://hub.example.test', 'https://user:password@hub.example.test',
    'https://hub.example.test/?private=value', 'https://hub.example.test/#fragment', 'https://hub.example.test/../secret',
    'https://hub.example.test/a%2fb', 'https://metadata.google.internal', 'https://hub.example.test/ bad']) {
    const input = pull(); input.source.endpoint = endpoint;
    assert.throws(() => makeImportedSkill(input, namespace), safeError);
  }
  for (const key of ['hubInstanceId', 'hubSkillId', 'sourceSkillId', 'publisherId']) {
    for (const value of [undefined, '', 'x'.repeat(181), 'with space', 'bad/slash', 'bad\nline', 'bad\n', 'bad\r', 'bad\u2028', 1]) {
      const input = pull(); input.source[key] = value;
      assert.throws(() => makeImportedSkill(input, namespace), safeError);
    }
    const input = pull(); input.source[key] = 'A_:-0' + 'z'.repeat(175);
    assert.match(makeImportedSkill(input, namespace).id, /^hub-[a-f0-9]{64}$/);
  }
  for (const version of [undefined, null, 0, -1, 1.5, '1', NaN, Infinity, 1e9 + 1]) {
    const input = pull(); input.source.version = version;
    assert.throws(() => makeImportedSkill(input, namespace), safeError);
  }
  for (const version of [1, 1e9]) assert.ok(makeImportedSkill({ ...pull(), source: { ...source, version } }, namespace));
  for (const scope of [undefined, null, [], {}, { ...namespace, agentKind: 'other' },
    { ...namespace, profileId: 'A'.repeat(64) }, { ...namespace, profileId: 'a'.repeat(63) },
    { ...namespace, profileId: namespace.profileId + '\n' }, { ...namespace, profileId: 1 }]) {
    assert.throws(() => makeImportedSkill(pull(), scope), safeError);
  }
  for (const input of [null, [], {}, { content, source: [] }, { content: null, source }]) {
    assert.throws(() => makeImportedSkill(input, namespace), safeError);
  }
});

async function fixture(t, host = false) {
  const state = { records: new Map(), gets: [], bundles: [], opened: [], modelRuns: [], modelCalls: 0 };
  const recordKey = (scope, id) => scope + ':' + id;
  const unexpected = () => { state.modelCalls++; assert.fail('No model, embedding, upsert or bundle export is allowed'); };
  const modelQueue = host ? {
    run: async (route, work) => {
      state.modelRuns.push(route);
      assert.equal(typeof route.modelKey, 'string', 'Only model-dependent work may enter this queue');
      return work();
    },
    complete: unexpected, close() {},
  } : undefined;
  const { server, close } = createSkillServer({ token: 'fixture-token', modelQueue, openEngine: async (scope) => {
    state.opened.push(scope);
    return {
      async getSkill(id, options) {
        assert.deepEqual(options, { namespace: scope }, 'Reading a skill must not record use or trials');
        state.gets.push({ id, options: structuredClone(options) });
        return structuredClone(state.records.get(recordKey(scope.profileId, id)) ?? null);
      },
      async importBundle(bundle) {
        assert.deepEqual(Object.keys(bundle).sort(), ['skills', 'version']);
        assert.equal(bundle.version, 1);
        assert.equal(bundle.skills.length, 1);
        state.bundles.push(structuredClone(bundle));
        const dto = bundle.skills[0];
        const key = recordKey(scope.profileId, dto.id);
        state.beforeImport?.(key, dto);
        if (state.records.has(key)) return { imported: 0, skipped: 1 };
        // Match the pinned public importer losing structured decision guidance.
        state.records.set(key, { ...structuredClone(dto), decisionGuidance: { preference: [], antiPattern: [] } });
        state.afterImport?.(key);
        return { imported: 1, skipped: 0 };
      },
      async listSkills(options) {
        assert.deepEqual(options.namespace, scope);
        return [...state.records.values()].filter((dto) => dto.ownerProfileId === scope.profileId);
      },
      async archiveSkill(id) { state.records.get(recordKey(scope.profileId, id)).status = 'archived'; },
      upsertSkill: unexpected, exportBundle: unexpected, llm: { complete: unexpected }, embedder: { embedOne: unexpected },
      async shutdown() {},
    };
  } });
  await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  t.after(async () => { server.closeAllConnections?.(); await close(); });
  const post = async (action, args = {}, options = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/skills`, {
      method: 'POST', headers: { Authorization: 'Bearer fixture-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: namespace.profileId, modelMode: host ? 'host' : undefined, ...options, action, args }),
      signal: AbortSignal.timeout(5000),
    });
    return { status: response.status, ...(await response.json()) };
  };
  return { state, post, key: (id, scope = namespace.profileId) => recordKey(scope, id) };
}

test('HTTP import uses a skills-only bundle, reads back scoped ownership and keeps guidance as text', async (t) => {
  const { state, post, key } = await fixture(t);
  const dto = makeImportedSkill(pull(), namespace);
  assert.deepEqual(await post('import_hub', pull()), { status: 200, result: { id: dto.id, status: 'candidate', imported: true, alreadyPresent: false } });
  assert.equal(state.bundles.length, 1);
  assertInitialSkill(state.bundles[0].skills[0]);
  assert.equal(state.gets.length, 2);
  assert.ok(state.gets.every(({ id }) => id === dto.id));
  const stored = state.records.get(key(dto.id));
  assert.deepEqual(stored.decisionGuidance, { preference: [], antiPattern: [] });
  assert.equal(stored.invocationGuide, dto.invocationGuide);
  const read = await post('get', { skillId: dto.id });
  assert.equal(read.result.invocationGuide, dto.invocationGuide);
  assertInitialSkill(read.result);
  const otherScope = 'b'.repeat(64);
  const other = await post('import_hub', pull(), { scope: otherScope });
  assert.equal(other.status, 200);
  assert.notEqual(other.result.id, dto.id);
  assertInitialSkill(state.records.get(key(other.result.id, otherScope)), otherScope);
  assert.equal(state.modelCalls, 0);
});

test('HTTP duplicate pull preserves archived status, trials, usage and timestamps without importing', async (t) => {
  const { state, post, key } = await fixture(t);
  const first = await post('import_hub', pull());
  const stored = state.records.get(key(first.result.id));
  Object.assign(stored, { status: 'archived', trialsAttempted: 12, trialsPassed: 9, usageCount: 14, updatedAt: 123, lastUsedAt: 122 });
  const before = structuredClone(stored);
  assert.deepEqual(await post('import_hub', pull()), {
    status: 200, result: { id: stored.id, status: 'archived', imported: false, alreadyPresent: true },
  });
  assert.deepEqual(state.records.get(key(stored.id)), before);
  assert.equal(state.bundles.length, 1);
});

test('HTTP rejects content, exact-ID and owner collisions without overwriting', async (t) => {
  for (const patch of [{ name: 'Different' }, { invocationGuide: 'Different' }, { id: 'fuzzy-result' },
    { ownerAgentKind: 'foreign' }, { ownerProfileId: 'b'.repeat(64) }, { ownerWorkspaceId: 'foreign' }]) {
    await t.test(Object.keys(patch)[0], async (t) => {
      const { state, post, key } = await fixture(t);
      const dto = makeImportedSkill(pull(), namespace);
      const existing = { ...dto, ...patch };
      state.records.set(key(dto.id), structuredClone(existing));
      const response = await post('import_hub', pull());
      assert.equal(response.status, 409);
      assert.match(response.error, /conflicts/);
      assert.deepEqual(state.records.get(key(dto.id)), existing);
      assert.equal(state.bundles.length, 0);
    });
  }
});

test('HTTP verifies importer read-back rather than trusting import counts', async (t) => {
  for (const patch of [{ id: 'wrong-id' }, { name: 'Wrong name' }, { invocationGuide: 'Wrong guide' },
    { ownerAgentKind: 'foreign' }, { ownerProfileId: 'b'.repeat(64) }, { ownerWorkspaceId: 'foreign' }]) {
    await t.test(Object.keys(patch)[0], async (t) => {
      const { state, post } = await fixture(t);
      state.afterImport = (key) => Object.assign(state.records.get(key), patch);
      assert.equal((await post('import_hub', pull())).status, 409);
      assert.equal(state.bundles.length, 1);
      assert.equal(state.gets.length, 2);
    });
  }
  await t.test('missing read-back', async (t) => {
    const { state, post } = await fixture(t);
    state.afterImport = (key) => state.records.delete(key);
    assert.equal((await post('import_hub', pull())).status, 500);
  });
});

test('HTTP handles transactional skip races as dedup or collision, never overwrite', async (t) => {
  for (const collision of [false, true]) await t.test(collision ? 'collision' : 'same-content race', async (t) => {
    const { state, post } = await fixture(t);
    let existing;
    state.beforeImport = (key, dto) => {
      existing = { ...structuredClone(dto), status: 'archived', trialsAttempted: 5, trialsPassed: 4 };
      if (collision) existing.name = 'Different';
      state.records.set(key, existing);
    };
    const response = await post('import_hub', pull());
    assert.equal(response.status, collision ? 409 : 200);
    if (!collision) assert.deepEqual(response.result, { id: existing.id, status: 'archived', imported: false, alreadyPresent: true });
    assert.equal(existing.trialsAttempted, 5);
    assert.equal(existing.status, 'archived');
  });
});

test('HTTP validation returns safe 400 errors before any get or import', async (t) => {
  const { state, post } = await fixture(t);
  for (const args of [{}, { content: { ...content, name: '' }, source },
    { content, source: { ...source, endpoint: 'https://user:private-value@hub.example.test' } },
    { content, source: { ...source, version: 0 } }, { content, source: { ...source, hubSkillId: 'bad/id' } }]) {
    const response = await post('import_hub', args);
    assert.equal(response.status, 400);
    assert.match(response.error, /^[\x20-\x7e]+$/);
    assert.doesNotMatch(response.error, /private-value/);
  }
  assert.equal((await post('import_hub', pull(), { scope: 'invalid' })).status, 400);
  assert.equal(state.gets.length, 0);
  assert.equal(state.bundles.length, 0);
});

test('host local import/read/archive need no model route; model-dependent actions reject missing routes', async (t) => {
  const { state, post } = await fixture(t, true);
  const imported = await post('import_hub', pull());
  assert.equal(imported.status, 200);
  const skillId = imported.result.id;
  assert.equal((await post('import_hub', pull())).result.alreadyPresent, true);
  for (const action of ['get', 'list', 'export']) {
    const response = await post(action, { skillId });
    assert.equal(response.status, 200, action);
    if (action === 'export') assert.ok(response.result.content.includes(content.decisionGuidance.antiPattern[0]));
  }
  assert.deepEqual(state.modelRuns, []);
  assert.equal(state.modelCalls, 0);
  assert.equal((await post('archive', { skillId })).status, 200);
  assert.deepEqual(state.modelRuns, []);
  for (const action of ['search', 'finish', 'feedback', 'close']) assert.equal((await post(action, {})).status, 409);
  const modelRoute = { sessionId: 'fixture-session', turnId: 'fixture-turn', modelKey: 'fixture/vendor/model', observedAt: Date.now() };
  const search = await post('search', {}, { modelRoute });
  assert.equal(search.status, 400);
  assert.deepEqual(state.modelRuns, [modelRoute]);
  assert.equal(state.modelCalls, 0);
});

test('imported names remain deterministic, bounded and valid Unicode without hiding the source title', () => {
  const input = pull(); input.content.name = '🙂'.repeat(80);
  const first = makeImportedSkill(input, namespace);
  assert.ok(first.name.length <= 160); assert.equal(first.name.isWellFormed(), true);
  assert.ok(first.invocationGuide.includes('Source title: ' + input.content.name));
  assert.equal(makeImportedSkill(input, namespace).name, first.name);
  input.source.version++;
  assert.notEqual(makeImportedSkill(input, namespace).name, first.name);
});
