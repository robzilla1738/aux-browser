// The scripted model, the stand-in tools and the five sequences of the recorded chat fixtures
// (vendor/aux-daemon/contract-chat-scenarios.mjs), shared by the engine's tests and its benchmark.
import path from 'node:path';

const engine = await (await import(path.join(import.meta.dirname, '../dist/aux-daemon.mjs'))).loadEngine();

export const MODEL = {id: 'fixture-model', name: 'Fixture model', api: 'fixture-api', provider: 'fixture', baseUrl: 'http://fixture.invalid', reasoning: true, input: ['text'],
  cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}, contextWindow: 100000, maxTokens: 4096};
export const usage = (input, output) => ({input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}});
export const reply = (blocks, reason = 'stop', errorMessage) => ({blocks, reason, errorMessage});
export const text = (...pieces) => ({type: 'text', pieces}), thinking = (...pieces) => ({type: 'thinking', pieces}), call = (id, name, args) => ({type: 'toolCall', id, name, args});
export const SEQUENCES = [
  ['plain-answer', 'What is two plus two?', [reply([text('Two plus ', 'two is ', 'four.')])]],
  ['answer-with-thinking', 'Is seven prime?', [reply([thinking('Seven has no divisors ', 'other than one and itself.'), text('Yes, seven ', 'is prime.')])]],
  ['tool-success', 'Look up the note.', [reply([text('I will look it up.'), call('call_fixture_1', 'fixture_lookup', {name: 'note'})], 'toolUse'), reply([text('The note says hello.')])]],
  ['tool-failure', 'Look up the missing note.', [reply([call('call_fixture_2', 'fixture_fail', {name: 'missing'})], 'toolUse'), reply([text('I could not find that note.')])]],
  ['stopped-turn', 'Write a long story.', [reply([text('Once upon a time, ')], 'aborted', 'Request was aborted')]],
];
export const TOOLS = [
  {name: 'fixture_lookup', label: 'Fixture lookup', description: 'Returns a fixed line.', parameters: {type: 'object', properties: {name: {type: 'string'}}, required: ['name']},
    async execute(id, args, signal, onUpdate) { onUpdate?.({content: [{type: 'text', text: 'looking'}], details: {progress: 1}}); return {content: [{type: 'text', text: 'hello'}], details: {name: args.name}}; }},
  {name: 'fixture_fail', label: 'Fixture failure', description: 'Always fails.', parameters: {type: 'object', properties: {name: {type: 'string'}}, required: ['name']},
    async execute() { throw Error('No such note: missing'); }},
];

/** A clock the test moves, as the recording's harness did. */
export function fakeClock(start = Date.UTC(2026, 0, 1)) {
  const real = Date.now;
  let now = start;
  Date.now = () => now;
  return {advance: ms => { now += ms; }, restore: () => { Date.now = real; }};
}

/** A scripted model as a stream function: the events a provider emits for one reply. `seen` collects what each call was sent. */
export function scripted(clock, replies, seen = []) {
  let turn = 0;
  return (model, context, options) => {
    seen.push(structuredClone({systemPrompt: context.systemPrompt, messages: context.messages, tools: context.tools?.map(({name, description, parameters}) => ({name, description, parameters}))}));
    const stream = engine.createAssistantMessageEventStream(), {blocks, reason, errorMessage, hold} = replies[turn++];
    const message = {role: 'assistant', content: [], api: MODEL.api, provider: MODEL.provider, model: MODEL.id, usage: usage(0, 0), stopReason: 'stop', timestamp: Date.now()};
    const partial = () => structuredClone(message);
    (async () => {
      stream.push({type: 'start', partial: partial()});
      for (const block of blocks) {
        const contentIndex = message.content.length;
        clock.advance(20);
        if (block.type === 'toolCall') {
          const json = JSON.stringify(block.args), half = Math.ceil(json.length / 2);
          message.content.push({type: 'toolCall', id: block.id, name: block.name, arguments: {}});
          stream.push({type: 'toolcall_start', contentIndex, partial: partial()});
          for (const delta of [json.slice(0, half), json.slice(half)]) stream.push({type: 'toolcall_delta', contentIndex, delta, partial: partial()});
          message.content[contentIndex].arguments = block.args;
          stream.push({type: 'toolcall_end', contentIndex, toolCall: structuredClone(message.content[contentIndex]), partial: partial()});
          continue;
        }
        const field = block.type;
        message.content.push({type: field, [field]: ''});
        stream.push({type: `${field}_start`, contentIndex, partial: partial()});
        for (const delta of block.pieces) { clock.advance(20); message.content[contentIndex][field] += delta; stream.push({type: `${field}_delta`, contentIndex, delta, partial: partial()}); }
        stream.push({type: `${field}_end`, contentIndex, content: message.content[contentIndex][field], partial: partial()});
      }
      message.usage = usage(12, 8);
      message.stopReason = reason;
      // A reply that is still arriving when the run is stopped ends as a provider's does: aborted.
      if (hold) {
        const stopped = await Promise.race([hold.then(() => false), new Promise(resolve => options?.signal?.addEventListener('abort', () => resolve(true), {once: true}))]);
        if (stopped) {
          message.stopReason = 'aborted';
          message.errorMessage = 'Request was aborted';
          stream.push({type: 'error', reason: 'aborted', error: partial()});
          stream.end?.();
          return;
        }
      }
      if (errorMessage) { message.errorMessage = errorMessage; stream.push({type: 'error', reason, error: partial()}); }
      else stream.push({type: 'done', reason, message: partial()});
      stream.end?.();
    })();
    return stream;
  };
}

