import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHostModelQueue } from '../host-model-queue.mjs';

// Test-only response source. Production message bytes, provider validation and HTTP delivery remain unchanged.
export function hostLifecycleFixture(memos, responses) {
  const queue = createHostModelQueue();
  const operations = new AsyncLocalStorage();
  const waiting = [];
  const errors = [];
  let stopped = false, pump;
  memos.registerHostLlmBridge({ id: 'host-full-lifecycle-fixture', complete(input) {
    const result = queue.complete(input);
    waiting.push({ input, options: operations.getStore() });
    void result.catch(error => { if (/route unavailable/.test(error.message)) errors.push(error.message); });
    return result;
  } });
  const client = memos.createLlmClient({ ...memos.DEFAULT_CONFIG.llm, provider: 'host', model: 'current', fallbackToHost: false, maxRetries: 0 });
  const llm = { ...client,
    complete: (input, options) => operations.run(options, () => client.complete(input, options)),
    completeJson: (input, options) => operations.run(options, () => client.completeJson(input, options)),
  };
  return { queue, llm, errors,
    start(port, token) {
      const call = async args => {
        const response = await fetch(`http://127.0.0.1:${port}/v1/models`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify(args),
        });
        assert.equal(response.status, 200);
        return (await response.json()).result;
      };
      pump = (async () => {
        while (!stopped) {
          const job = await call({ action: 'next' });
          if (!job) { await sleep(2); continue; }
          const request = waiting.shift();
          assert.ok(request?.options?.op, 'model operation must remain observable to this test fixture');
          const actual = job.messages.map(message => message.content).join('\n');
          assert.equal(actual, request.input.messages.filter(message => message.role !== 'system').map(message => message.content).join('\n'));
          const options = request.options;
          const result = options.validate || options.schemaHint
            ? await responses.completeJson(request.input.messages, options)
            : await responses.complete(request.input.messages, options);
          const text = result.raw ?? result.text;
          const settled = await call({ action: 'settle', id: job.id, modelKey: (job.recoveryReview ?? job.route).modelKey, text });
          assert.equal(settled.accepted, true);
        }
      })().catch(error => { errors.push(error.stack); queue.close(); });
    },
    async stop() { stopped = true; await pump; queue.close(); memos.registerHostLlmBridge(null); },
  };
}
