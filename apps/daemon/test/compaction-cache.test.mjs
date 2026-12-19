import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {ChatSession, COMPACTION_RATE_LIMITED, memoryChatStore} from '../src/engine/session.ts';
import {messagesSize, shortened, writeSummary} from '../src/engine/summary.ts';
import {compactionBudget, DEFAULT_COMPACTION} from '../src/engine/compaction.ts';
import {COMPACTION_HEADINGS, COMPACTION_NUDGE, compactionPrompt, isCompactionSummary} from '../src/prompts/background.ts';

const MODEL = {id: 'cache-model', name: 'Cache model', api: 'fixture-api', provider: 'fixture', baseUrl: 'http://fixture.invalid', reasoning: false, input: ['text'],
  cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}, contextWindow: 200_000, maxTokens: 8192};
const usage = (prompt, output = 50) => ({input: prompt, output, cacheRead: 0, cacheWrite: 0, totalTokens: prompt + output, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}});
const user = text => ({role: 'user', content: [{type: 'text', text}], timestamp: Date.now()});
const SUMMARY = `${COMPACTION_HEADINGS.join('\n- x\n')}\n- x`;
const TOOL = {name: 'lookup', label: 'Lookup', description: 'Looks up.', parameters: {type: 'object', properties: {q: {type: 'string'}}, required: ['q']},
  async execute(_id, {q}) { return {content: [{type: 'text', text: `found ${q} `.repeat(40)}]}; }};

test('a compaction keeps a fifth of the window (at least 20,000) and lets the summary use the model\'s output, unless the person set figures', () => {
  const budget = (settings, contextWindow, maxTokens) => {
    const {reserveTokens, keepRecentTokens} = compactionBudget({...DEFAULT_COMPACTION, ...settings}, {contextWindow, maxTokens});
    return [reserveTokens, keepRecentTokens];
  };
  assert.deepEqual(budget({}, 1_000_000, 128_000), [128_000, 200_000], 'a 1M window keeps 200K, the summary up to its 128K output');
  assert.deepEqual(budget({}, 128_000, 128_000), [32_000, 25_600], 'each within the window: a quarter for the summary');
  assert.deepEqual([budget({}, 64_000, 8192)[1], budget({}, 32_000, 8192)[1]], [20_000, 10_666], 'a small window keeps what it kept before: 20,000, within a third');
  assert.deepEqual(budget({reserveTokens: 4000, keepRecentTokens: 9000}, 1_000_000, 128_000), [4000, 9000], 'the person\'s figures win');
  assert.deepEqual(budget({keepRecentTokens: 900_000}, 1_000_000, 128_000), [128_000, 333_333], 'and still fit the window');
});

/** A model whose replies are given in order, the chat's and the summaries' apart (a summary's request ends with its
 * instruction or its reminder); each is `{text?, call?, prompt (its reported prompt size), error?, hold?}`. */
function model(replies, summaries, seen = []) {
  return (_model, context, options) => {
    const last = JSON.stringify(context.messages.at(-1)?.content), summary = last.includes('Use exactly this format') || last.includes(COMPACTION_NUDGE.slice(0, 30));
    const given = (summary ? summaries.shift() : replies.shift()) ?? {text: SUMMARY};
    seen.push({messages: structuredClone(context.messages), options, summary});
    const stream = createAssistantMessageEventStream();
    const message = {role: 'assistant', api: MODEL.api, provider: MODEL.provider, model: MODEL.id, timestamp: Date.now(), usage: usage(given.prompt ?? 100),
      content: [...given.text ? [{type: 'text', text: given.text}] : [], ...given.call ? [{type: 'toolCall', id: given.call, name: 'lookup', arguments: {q: given.call}}] : []],
      stopReason: given.error ? 'error' : given.call ? 'toolUse' : 'stop', ...given.error ? {errorMessage: given.error} : {}};
    (async () => {
      stream.push({type: 'start', partial: {...message, content: []}});
      await given.hold;
      stream.push(given.error ? {type: 'error', reason: 'error', error: message} : {type: 'done', reason: message.stopReason, message});
      stream.end?.();
    })();
    return stream;
  };
}
const summarize = (_preparation, {request, maxTokens, signal, instructions, reason}) =>
  writeSummary(request, {prompt: update => compactionPrompt(instructions, update), nudge: COMPACTION_NUDGE, accepts: isCompactionSummary}, {maxTokens, signal, overflow: reason === 'overflow'});
function session(replies, summaries = [], extra = {}) {
  const memory = memoryChatStore(), seen = [], events = [];
  const made = new ChatSession({model: MODEL, systemPrompt: () => 'You are Aux.', tools: [TOOL], streamFn: model(replies, summaries, seen), store: memory.store, sleep: async () => {}, summarize,
    compaction: {enabled: true, reserveTokens: 4000, keepRecentTokens: 200, threshold: 100_000}, ...extra});
  made.subscribe(event => events.push(event));
  return {made, seen, events, ...memory};
}
const lastText = request => request.messages.at(-1).content.map?.(part => part.text).join('') ?? request.messages.at(-1).content;

test('a chat loaded with history sends its system prompt and tools first in every request', async () => {
  const history = [user('old question'), {role: 'assistant', content: [{type: 'text', text: 'old answer'}], stopReason: 'stop', usage: usage(10), timestamp: 1, api: MODEL.api, provider: MODEL.provider, model: MODEL.id}];
  const {made, seen} = session([{text: 'Again.'}, {text: 'Third.'}], [], {context: history});
  await made.prompt(user('new'));
  await made.prompt(user('newer'));
  for (const request of seen) {
    assert.deepEqual([request.messages[0].role, request.messages[0].content, request.messages[0].toolsAdded.map(tool => tool.name)], ['system', 'You are Aux.', ['lookup']]);
    assert.equal(request.messages.filter(message => message.role === 'system').length, 1);
  }
  assert.deepEqual(JSON.stringify(seen[1].messages.slice(0, seen[0].messages.length)), JSON.stringify(seen[0].messages), 'the second request extends the first');
  assert.equal(made.messages[0].role, 'system', 'the context keeps its system message first');
});

test('the summary is the chat\'s next request: its prefix is the last request\'s, byte for byte, then the instruction', async () => {
  const {made, seen, state, events} = session([{call: 'a', prompt: 1000}, {call: 'b', prompt: 120_000}, {text: 'Done.', prompt: 5000}], [{text: SUMMARY}, {text: 'No format.'}, {text: SUMMARY}]);
  await made.prompt(user('Look things up.'));
  const [, second, summary, after] = seen;
  assert.equal(JSON.stringify(summary.messages.slice(0, second.messages.length)), JSON.stringify(second.messages), 'the summary request reads the cached prefix');
  assert.match(lastText(summary), /^Summarize the conversation above for the next turn/);
  assert.equal(summary.options.maxTokens, 4000);
  const row = state.rows.find(stored => stored.role === 'compaction');
  assert.deepEqual([row.summary, row.usage.input, row.provider, row.model, row.api], [SUMMARY, 100, MODEL.provider, MODEL.id, MODEL.api], 'the summary\'s cost is on its row, with the model it was spent on');
  assert.match(JSON.stringify(after.messages[1]), /<summary>\\n## Goal/);
  assert.deepEqual(events.filter(event => event.type.startsWith('auto_compaction')).map(event => event.type), ['auto_compaction_start', 'auto_compaction_end']);
  // A second compaction updates the summary the chat has, and a reply without the format is reminded once.
  await made.compact();
  const update = seen.at(-1);
  assert.equal(lastText(update), COMPACTION_NUDGE);
  assert.match(lastText({messages: update.messages.slice(0, -1)}), /^Update the summary at the start of this conversation/);
});

test('a conversation too long for the summary is sent as text, shortened in stages, and shrunk after a refusal for size', async () => {
  const sent = [], big = 'A paragraph of real text. '.repeat(3000);
  const conversation = [{role: 'system', content: 'You are Aux.', toolsAdded: [{name: 'webfetch'}], timestamp: 0},
    user('Delivery by Friday.'), {role: 'assistant', content: [{type: 'toolCall', id: 'P1', name: 'webfetch', arguments: {url: 'https://shop.example'}}], stopReason: 'toolUse', timestamp: 1},
    {role: 'toolResult', toolCallId: 'P1', toolName: 'webfetch', content: [{type: 'text', text: `${big} Price $17.`}, {type: 'image', data: 'private_image', mimeType: 'image/png'}], isError: false, timestamp: 2},
    user('And the colour?'), {role: 'assistant', content: [{type: 'text', text: 'Blue.'}], stopReason: 'stop', timestamp: 3}];
  const replies = [{stopReason: 'error', errorMessage: 'prompt is too long: 9000 tokens > 8192 maximum'}, {stopReason: 'stop', content: [{type: 'text', text: SUMMARY}]}];
  const request = {conversation, lead: conversation.slice(0, 1), measured: 3000, window: 8192,
    send: async messages => (sent.push(messages), {usage: usage(10), ...replies[sent.length - 1]})};
  const written = await writeSummary(request, {prompt: () => 'Summarize.', nudge: 'Again.', accepts: isCompactionSummary}, {maxTokens: 1000, signal: new AbortController().signal});
  assert.equal(written.text, SUMMARY);
  assert.equal(sent[0].length, conversation.length + 1, 'what fits goes unchanged first');
  const text = sent[1].at(-2).content;
  assert.ok(messagesSize(sent[1]) <= Math.floor(3000 * 0.85) + 50, 'the retry aims at 85% of the refused request');
  assert.deepEqual(sent[1][0].toolsAdded, [], 'a transcript declares no tools');
  assert.ok(text.includes('[Tool result of webfetch]') && !text.includes('private_image') && text.includes('characters omitted'), 'tool outputs cut first, image bytes never sent');
  assert.match(text, /\[User\]: And the colour\?/);
  // At the tightest, only the user's words remain, and the newest exchange always does.
  const tight = shortened(request, 120).at(-1).content;
  assert.match(tight, /older exchange omitted|\[User\]: And the colour\?/);
  assert.ok(!tight.includes('A paragraph'), 'tool outputs are the first to go');
  assert.equal(shortened(request, 10), undefined);
});

test('a summary is written in the background ahead of the threshold, without holding up the turn, and used when it is due', async () => {
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  // 60,000 of a 100,000 threshold is within the lead (60,000, or here half the 99,000 the cycle began with): it starts.
  const replies = [{call: 'a', prompt: 1_000}, {call: 'b', prompt: 60_000}, {text: 'First done.', prompt: 61_000}];
  const {made, seen, state, events} = session(replies, [{text: SUMMARY, hold}]);
  await made.prompt(user('Start.'));
  assert.equal(made.status, 'idle', 'the turn finished while its summary was still being written');
  const [read, background] = [seen[1], seen.find(request => request.summary)];
  assert.equal(JSON.stringify(background.messages.slice(0, -1)), JSON.stringify(read.messages), 'the background summary reads the prefix the provider just read');
  assert.equal(events.filter(event => event.type === 'auto_compaction_start').length, 0, 'nothing is shown while it is written');
  release();
  replies.push({call: 'c', prompt: 110_000}, {text: 'All done.', prompt: 30_000});
  await made.prompt(user('More, while it was written.'));
  const row = state.rows.find(stored => stored.role === 'compaction');
  assert.equal(row.summary, SUMMARY);
  assert.equal(seen.filter(request => request.summary).length, 1, 'compaction used the held summary: no request was made for it');
  assert.equal(typeof row.firstKeptMessageTimestamp, 'number', 'the kept tail is found again on load');
  const kept = made.messages.slice(2).map(message => message.role);
  assert.deepEqual(kept.slice(0, 1), ['assistant'], 'the tail starts at the reply the summary stopped before');
  assert.ok(made.messages.some(message => message.role === 'user' && message.content[0].text === 'More, while it was written.'), 'what arrived meanwhile is kept');
});

test('a held summary is kept with the chat: a reload uses it and shows its cost, and the chat is not let go while it is written', async () => {
  let release;
  const hold = new Promise(resolve => { release = resolve; }), writing = [];
  const first = session([{call: 'a', prompt: 1_000}, {call: 'b', prompt: 60_000}, {text: 'First done.', prompt: 61_000}], [{text: SUMMARY, hold}], {onBackgroundSummary: on => writing.push(on)});
  await first.made.prompt(user('Start.'));
  assert.deepEqual([writing, first.state.summaries], [[true], undefined], 'being written: nothing saved, the chat held');
  release();
  while (writing.length < 2) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([writing, first.state.summaries.held.text, first.state.summaries.spent.input], [[true, false], SUMMARY, 100]);
  // The chat is let go and loaded again from what was stored: the compaction that comes due takes the saved summary.
  const again = session([{call: 'c', prompt: 110_000}, {text: 'All done.', prompt: 30_000}], [], {context: structuredClone(first.made.messages), summaries: first.state.summaries});
  await again.made.prompt(user('Later.'));
  const row = again.state.rows.find(stored => stored.role === 'compaction');
  assert.deepEqual([row.summary, row.usage.input, again.seen.filter(request => request.summary).length], [SUMMARY, 100, 0]);
  assert.deepEqual([again.state.summaries.held, again.state.summaries.spent], [undefined, undefined], 'taken by the compaction');
  // Another conversation's (the chat was cleared): nothing is taken back, and the saved summaries go.
  const cleared = session([], [], {context: [], summaries: first.state.summaries});
  assert.deepEqual(cleared.state.summaries, {});
});

test('a summary throttled again on its retry is not tried again until the chat changes; background summaries can be turned off', async () => {
  // Finish the turn before compacting so the manual request sees the exact transcript that was throttled.
  const limited = session([{call: 'a', prompt: 1000}, {text: 'Done.', prompt: 120_000}, {text: 'Again.', prompt: 120_000}],
    [{error: '429 rate limit reached'}, {error: '429 rate limit reached'}, {text: SUMMARY}]);
  await limited.made.prompt(user('Go.'));
  assert.equal(limited.made.status, 'idle');
  assert.ok(limited.events.some(event => event.type === 'auto_compaction_end' && event.errorMessage === COMPACTION_RATE_LIMITED));
  assert.equal(await limited.made.compact(), false, 'the memo answers without a request');
  assert.equal(limited.seen.filter(request => request.summary).length, 2, 'the summary and its one retry');
  await limited.made.prompt(user('Now try again.'));
  assert.equal(limited.seen.filter(request => request.summary).length, 3, 'new history allows another summary');
  const off = session([{call: 'a', prompt: 50_000}, {text: 'Done.', prompt: 51_000}], [], {compaction: {enabled: true, reserveTokens: 4000, keepRecentTokens: 200, threshold: 100_000, background: false}});
  await off.made.prompt(user('Start.'));
  assert.equal(off.seen.length, 2, 'no background summary');
});

test('the token and cost effect of reading the summary from the cache, in a simulated chat', () => {
  // A chat at the 170,000-token threshold of a 200,000 window; the summary is about 3,000 tokens. Claude Sonnet prices per
  // million tokens: input 3, cache read 0.30, cache write 3.75, output 15. Before: a new request of the transcript as text
  // (no cache), split into excerpts and summarised twice when it is over the window. Now: the same prefix, read from the
  // cache, then the instruction (about 350 tokens) and the summary.
  const context = 170_000, instruction = 350, output = 3_000, price = {input: 3, read: 0.3, output: 15};
  const before = context * price.input + output * price.output, now = context * price.read + instruction * price.input + output * price.output;
  const cost = dollars => (dollars / 1e6).toFixed(3);
  console.log(`summary of a ${context}-token chat: before $${cost(before)} (${context} uncached input tokens), now $${cost(now)} (${context} cached, ${instruction} new); ${Math.round((1 - now / before) * 100)}% less`);
  assert.ok(now < before / 2);
});
