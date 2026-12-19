import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {withReportedCost} from '../src/models/provider-cost.ts';

const usage = () => ({input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}});
const message = () => ({role: 'assistant', content: [], api: 'openai-completions', provider: 'openrouter', model: 'openai/gpt-5.4', usage: usage(), stopReason: 'stop', timestamp: 1});
const model = {api: 'openai-completions', provider: 'openrouter', id: 'openai/gpt-5.4'};

test('the reported cost observer flushes a final SSE event without changing the response bytes', async () => {
  const payload = 'data: {"usage":{"cost":0.125},"choices":[]}\n';
  let received = '';
  const source = fetcher => {
    const stream = createAssistantMessageEventStream(), done = message();
    void (async () => {
      const response = await fetcher('https://openrouter.ai/api/v1/chat/completions', {});
      received = await response.text();
      stream.push({type: 'start', partial: {...done, content: []}});
      stream.push({type: 'done', reason: 'stop', message: done});
      stream.end();
    })();
    return stream;
  };
  const wrapped = withReportedCost(model, source, async () => new Response(payload, {status: 200, headers: {'content-type': 'text/event-stream'}}));
  const events = [];
  for await (const event of wrapped) events.push(event);
  const done = events.find(event => event.type === 'done').message;
  assert.equal(done.usage.cost.total, 0.125);
  assert.equal(done.auxCostKind, 'api-reported');
  assert.equal(received, payload);
});

test('a source pump failure becomes a provider error event instead of an unhandled rejection', async () => {
  const partial = {...message(), content: [{type: 'text', text: 'partial'}]};
  const source = () => {
    const stream = createAssistantMessageEventStream();
    stream[Symbol.asyncIterator] = async function* () {
      yield {type: 'start', partial};
      throw new Error('pump failed');
    };
    return stream;
  };
  const wrapped = withReportedCost(model, source, async () => new Response('not used', {status: 200}));
  const events = [];
  for await (const event of wrapped) events.push(event);
  assert.deepEqual(events.map(event => event.type), ['start', 'error']);
  assert.equal(events[1].error.errorMessage, 'pump failed');
  assert.equal(events[1].error.content[0].text, 'partial');
  assert.equal((await wrapped.result()).errorMessage, 'pump failed');
});
