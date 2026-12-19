import assert from 'node:assert/strict';
import {test} from 'node:test';
import {channel, GROUP, OWNER} from './channels-harness.mjs';

const MODELS = [{provider: 'openai', id: 'gpt-x', name: 'GPT X', contextWindow: 1000, availableThinkingLevels: ['off', 'high']}, {provider: 'anthropic', id: 'opus', name: 'Opus', contextWindow: 1000}];

test('Telegram\'s /model, /effort and /sessions answer cards whose buttons choose, for their requester while the chat is the card\'s (CLI-202)', async () => {
  const cards = [];
  const live = channel({models: MODELS, transport: {postCard: async (_to, card) => (cards.push(card), {messageId: `card-${cards.length}`})}});
  live.principals.add('pat');
  const press = (userId, value, messageId = `card-${cards.length}`) => live.pipeline.handleAction(0, {connectionId: 'c1', transportThreadId: GROUP.transportThreadId, messageId, userId, value});
  const edits = () => live.calls.filter(([name]) => name === 'edit').map(([, id, text]) => [id, text]);
  await live.say(OWNER, 'Hello.');
  await live.say(OWNER, '/model');
  assert.deepEqual(cards[0].rows.map(row => row.map(button => button.label)), [['✓ GPT X (Openai)'], ['Opus (Anthropic)']]);
  assert.ok(cards[0].rows.flat().every(button => button.value.length <= 38), 'each fits Telegram\'s button data');
  await press('pat', cards[0].rows[1][0].value);
  assert.equal(live.chats.get('chat-1').model.modelId, 'gpt-x', 'another principal\'s press does not count');
  await press('owner', cards[0].rows[1][0].value);
  assert.deepEqual([live.chats.get('chat-1').model.modelId, edits()], ['opus', [['card-1', 'Switched to Opus · effort off.']]], 'the requester\'s does, and the card shows it');
  await live.say(OWNER, '/model 1');
  await live.say(OWNER, '/effort');
  await press('owner', cards[1].rows[1][0].value);
  assert.deepEqual([live.chats.get('chat-1').model.thinkingLevel, edits().at(-1)], ['high', ['card-2', 'Effort set to high.']]);
  // A card made for a chat the conversation has since left answers that it changed.
  await live.say(OWNER, '/sessions');
  const sessions = cards[2];
  await live.say(OWNER, '/new');
  await live.say(OWNER, 'Something else.');
  await press('owner', sessions.rows[0][0].value, 'card-3');
  assert.deepEqual(edits().at(-1), ['card-3', 'Active session changed. Open the picker again.']);
  // Elsewhere, and when a card can't be shown, the text form numbers the rows.
  const plain = channel({models: MODELS});
  await plain.say(OWNER, 'Hello.');
  await plain.say(OWNER, '/model');
  assert.equal(plain.posted.at(-1), 'Model: GPT X (Openai) · effort off\n\n1. ✓ GPT X (Openai)\n2. Opus (Anthropic)');
});

test('/usage shows the context and the plan\'s usage windows (CLI-204)', async () => {
  const resetsAt = Math.floor(Date.now() / 1000) + 2 * 3600;
  const live = channel({models: MODELS, usage: [{label: '5-hour', usedPercent: 41.6, resetsAt}, {label: 'Weekly', usedPercent: 12, resetsAt: null}]});
  await live.say(OWNER, 'Hello.');
  live.chats.set('chat-1', {...live.chats.get('chat-1'), contextWindow: {usedTokens: 250, totalTokens: 1000}});
  await live.say(OWNER, '/usage');
  assert.equal(live.posted.at(-1), 'Model: gpt-x · effort off\n\nContext: 250 / 1,000 tokens (25%)\n\nUsage:\n- 5-hour: 42% used, resets in 2 h\n- Weekly: 12% used');
});

test('a question or an approval answered in the Aux app or on the phone: the channel stops waiting, the run types again, and the next message and a /stop reach the chat (CLI-201)', async t => {
  t.mock.timers.enable({apis: ['setInterval']});
  for (const kind of ['approval', 'ask-user-question']) {
    let typed = 0, carryOn;
    const waiting = new Promise(resolve => { carryOn = resolve; }), suspension = {toolCallId: 'call-1', kind, request: {}};
    const live = channel({whileRunning: 'steer', transport: {postPrompt: async () => ({messageId: 'card'}), setTyping: async () => void typed++, clearTyping: async () => {}}, run: async ({chatId}) => {
      live.chats.set(chatId, {...live.chats.get(chatId), status: 'suspended', suspension});
      live.running.add(chatId);
      await live.pipeline.suspended(0, chatId, suspension);
      await waiting;
    }});
    const pending = () => live.db.prepare('SELECT pending_tool_call_id FROM channel_conversations').get()?.pending_tool_call_id;
    const said = live.say(OWNER, 'Do it.');
    while (!pending()) await new Promise(resolve => setImmediate(resolve));
    const answered = {...suspension, resolvedAt: new Date().toISOString()};
    live.chats.set('chat-1', {...live.chats.get('chat-1'), status: 'running', suspension: answered});
    await live.pipeline.suspensionChanged(0, 'chat-1', answered);
    assert.deepEqual([pending(), typed], [null, 2], `${kind}: no longer waited on, and typing again`);
    for (const [id, text] of [['m-2', 'Also add tests.'], ['m-3', '/stop']]) live.pipeline.acceptInboundEvent({accountId: 0, connectionId: 'c1', platform: 'telegram', receivedAt: Date.now(),
      conversation: GROUP, sender: OWNER, message: {id, text, mention: {addressed: true, reason: 'native'}, mentions: []}, attachments: []});
    while (live.turns.length < 3) await new Promise(resolve => setImmediate(resolve));
    // A /stop is handed on at once; a message waits out its batch.
    assert.deepEqual([live.suspensions, live.turns.slice(1).map(turn => turn.steer ? 'steer' : turn.interrupt ? 'interrupt' : 'run')], [[], ['interrupt', 'steer']], `${kind}: no answer`);
    carryOn();
    await said;
  }
});
