import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../renderer/app.js', import.meta.url), 'utf8');
const declaration = source.match(/^function submit\(id, run\) \{[\s\S]*?^\}/m)?.[0];
assert.ok(declaration, 'Panel submission helper must be available for focused testing');

function fixture(busy = false) {
  const state = { busy }; let listener; let execution; let snapshots = 0; let locks = 0;
  const controls = [{ name: 'memoryUrl', value: 'https://memory.example.test', disabled: false }, { name: 'memoryAuth', value: 'bearer', disabled: false }];
  const form = { controls, addEventListener: (type, handler) => { assert.equal(type, 'submit'); listener = handler; } };
  class FormData {
    constructor(value) { assert.equal(value, form); snapshots++; this.values = new Map(controls.filter(c => !c.disabled).map(c => [c.name, c.value])); }
    [Symbol.iterator]() { return this.values[Symbol.iterator](); }
  }
  const submit = vm.runInNewContext('(' + declaration + ')', {
    $: () => form, state, FormData,
    perform: (run) => { locks++; controls.forEach(c => { c.disabled = true; }); execution = Promise.resolve(run()); },
  });
  let prevented = false;
  return { submit, form, controls, fire: () => { listener({ currentTarget: form, preventDefault: () => { prevented = true; } }); return execution; }, counts: () => ({ snapshots, locks, prevented }) };
}

test('form values are captured before controls are locked for approval', async () => {
  const f = fixture(); let actual;
  f.submit('remote-settings', async (form, data) => {
    assert.equal(form, f.form); assert.ok(f.controls.every(c => c.disabled));
    f.controls[0].value = 'https://changed.example.test';
    actual = Object.fromEntries(data);
  });
  await f.fire();
  assert.deepEqual(actual, { memoryUrl: 'https://memory.example.test', memoryAuth: 'bearer' });
  assert.deepEqual(f.counts(), { snapshots: 1, locks: 1, prevented: true });
});

test('busy submissions neither recapture a locked form nor dispatch another operation', async () => {
  const f = fixture(true); let calls = 0;
  f.submit('remote-settings', () => { calls++; });
  await f.fire();
  assert.equal(calls, 0); assert.deepEqual(f.counts(), { snapshots: 0, locks: 0, prevented: true });
});

const connectionSource = await readFile(new URL('../renderer/features.js', import.meta.url), 'utf8');

function restFixture(remoteResult) {
  const remote = { memoryUrl: 'https://memory.example.test/rest', revision: 'remote-revision' };
  const confirmations = [];
  const reads = [];
  const output = { hidden: true, textContent: '' };
  let submitRest;
  vm.runInNewContext(connectionSource + '\nbindConnectionFeatures();', {
    state: { remote },
    $: id => { assert.equal(id, 'remote-result'); return output; },
    click() {},
    submit(id, run) { if (id === 'rest-operation') submitRest = run; },
    async confirmed(channel, payload, message) {
      confirmations.push({ channel, payload, message });
      return channel === 'memos.remote' ? remoteResult : null;
    },
    async memory(action, payload) {
      reads.push({ action, payload });
      return action === 'get' ? { memory: { text: 'Reviewed local memory' } } : { added: 1, conflicts: 0 };
    },
  });
  const execute = action => submitRest(null, Object.entries({ action, library: 'default', kind: 'text', page: '1',
    text: 'Text from form', memoryId: 'entry-id', userId: 'remote-user', cubeId: 'remote-cube' }));
  return { remote, confirmations, reads, output, execute };
}

test('REST status reaches confirmation and displays the response', async () => {
  const f = restFixture({ status: 'ready' });
  assert.equal(await f.execute('status'), 'REST 操作已完成。');
  assert.equal(f.confirmations.length, 1);
  const [{ channel, payload, message }] = f.confirmations;
  assert.equal(channel, 'memos.remote');
  assert.equal(payload.action, 'status');
  assert.equal(payload.remoteRevision, f.remote.revision);
  assert.ok(message.endsWith(f.remote.memoryUrl + '\n用户 remote-user\nCube remote-cube'));
  assert.equal(f.output.hidden, false);
  assert.deepEqual(JSON.parse(f.output.textContent), { status: 'ready' });
});

test('REST push and delete display the exact target in the confirmation', async () => {
  const push = restFixture({ stored: 1 });
  await push.execute('push');
  assert.equal(push.confirmations[0].payload.text, 'Reviewed local memory');
  assert.match(push.confirmations[0].message, /将发送此记忆：\nReviewed local memory$/);
  const deletion = restFixture({ deleted: 1 });
  await deletion.execute('delete');
  assert.match(deletion.confirmations[0].message, /将删除远程记录 entry-id$/);
});

test('REST pull previews the transfer before asking to write to SQLite', async () => {
  const f = restFixture({ page: 1, memories: [{ text: 'Remote memory' }], content: 'fixture-snapshot' });
  assert.equal(await f.execute('pull'), '已取消写入本地库。');
  assert.equal(f.reads.length, 1);
  assert.equal(f.reads[0].action, 'preview_snapshot');
  assert.equal(f.reads[0].payload.content, 'fixture-snapshot');
  assert.deepEqual(f.confirmations.map(({ channel }) => channel), ['memos.remote', 'memos.memory']);
  assert.equal(f.confirmations[1].payload.action, 'import_snapshot');
  assert.equal(f.confirmations[1].payload.content, 'fixture-snapshot');
  assert.equal(JSON.parse(f.output.textContent).content, undefined);

});

test('REST mixed search discloses the optional second request and displays a partial result', async () => {
  const partial = { collections: { text: [{ searchMode: 'mixture' }], skill: [] }, supplement: { categories: ['skill'], httpStatus: 503 } };
  const cancelled = restFixture(null);
  assert.equal(await cancelled.execute('mixed_search'), '已取消。');
  assert.equal(cancelled.output.hidden, true);
  const f = restFixture(partial);
  assert.match(await f.execute('mixed_search'), /快速补查不可用（HTTP 503）/);
  assert.equal(f.confirmations.length, 1);
  const [{ payload, message }] = f.confirmations;
  assert.equal(payload.text, 'Text from form');
  assert.equal(payload.remoteRevision, f.remote.revision);
  assert.ok(message.includes(f.remote.memoryUrl + '\n用户 remote-user\nCube remote-cube\n'));
  assert.match(message, /同一服务和 Cube 再发送一次查询/);
  assert.deepEqual(JSON.parse(f.output.textContent), partial);
});
