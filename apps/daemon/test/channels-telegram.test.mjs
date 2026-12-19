import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const BOT = 7000000002, TOKEN = `${BOT}:test-token-for-the-fake-bot-api`, STRANGER = {id: 4242, is_bot: false, first_name: 'Robin', username: 'robin_gardens'};
const calls = [], updates = [{update_id: 1, message: {message_id: 10, date: 1767225600, chat: {id: STRANGER.id, type: 'private', first_name: 'Robin'}, from: STRANGER, text: 'Hello Aux'}}];
let polls = 0, nextMessageId = 100;
const textOf = params => params.text ?? params.rich_message?.markdown ?? '';
const api = createServer((request, response) => {
  // Only the Bot API's routes are read: another program on this Mac may probe any open port with `GET /`.
  if (!/^\/bot[^/]+\/\w+/.test(request.url)) return void response.writeHead(404).end();
  let body = '';
  request.on('data', chunk => { body += chunk; });
  request.on('end', async () => {
    const [, token, method] = /^\/bot([^/]+)\/(\w+)/.exec(request.url) ?? [], params = body ? JSON.parse(body) : {};
    const reply = result => response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({ok: true, result}));
    if (token !== TOKEN) return response.writeHead(401, {'content-type': 'application/json'}).end(JSON.stringify({ok: false, error_code: 401, description: 'Unauthorized'}));
    calls.push([method, params]);
    if (method === 'getMe') return reply({id: BOT, is_bot: true, first_name: 'Garden bot', username: 'garden_aux_bot', can_join_groups: true, can_read_all_group_messages: true});
    if (method === 'getUpdates') {
      polls++;
      const ready = updates.filter(update => update.update_id >= (params.offset ?? 0));
      if (!ready.length) await new Promise(resolve => setTimeout(resolve, 100));
      return reply(ready);
    }
    // A message sent or edited, plain or rich: the message as Telegram answers it.
    if (/^(send|edit)(?!ChatAction)/.test(method)) return reply({message_id: params.message_id ?? nextMessageId++, date: 1767225601, chat: {id: params.chat_id, type: 'private'}, text: textOf(params)});
    return reply(true);
  });
}).listen(0, '127.0.0.1');
await new Promise(resolve => api.once('listening', resolve));

// The Bot API is this fake: every request to api.telegram.org goes to it instead.
const realFetch = globalThis.fetch, base = `http://127.0.0.1:${api.address().port}`;
globalThis.fetch = (url, options) => realFetch(String(url instanceof Request ? url.url : url).replace('https://api.telegram.org', base), options);
const server = await startTestDaemon();
after(async () => {
  await server.close();
  globalThis.fetch = realFetch;
  api.close();
});
const apiCaller = await server.running.api(), caller = apiCaller.core.createCallerFactory(apiCaller.router)({});
const A = {accountId: 0};
const until = async (check, what) => {
  for (const started = Date.now(); Date.now() - started < 10_000; await new Promise(resolve => setTimeout(resolve, 25))) if (check()) return;
  // What the daemon logged about channels, for a failure's reason.
  assert.fail(`timed out waiting for ${what}: ${JSON.stringify(server.lines.filter(line => /Channel/i.test(JSON.stringify(line))).slice(-3))}`);
};
/** What the bot sent or edited, as [send | edit, chat, text]. */
const sent = () => calls.filter(([method]) => /^(send|edit)(?!ChatAction)/.test(method)).map(([method, params]) => [method.startsWith('send') ? 'send' : 'edit', params.chat_id, textOf(params)]);
const secrets = () => {
  try {
    return JSON.parse(readFileSync(path.join(server.home, 'control/secure-store.json'), 'utf8'));
  } catch {
    return {};
  }
};

test('a bad token is refused by the platform\'s check; nothing is kept', async () => {
  await assert.rejects(caller.channels.connections.create({...A, platform: 'telegram', projectId: null, botToken: `${BOT}:not-the-token-the-fake-knows`}),
    {code: 'BAD_REQUEST', message: 'Telegram bot authentication failed: Unauthorized'});
  assert.deepEqual(await caller.channels.connections.list(A), []);
});

test('connect, a stranger is challenged by getUpdates, Settings approves them, and removing stops the bot and clears its token', async () => {
  const made = await caller.channels.connections.create({...A, platform: 'telegram', projectId: null, botToken: TOKEN});
  assert.deepEqual({status: made.status, botUserId: made.botUserId, botName: made.botName, displayName: made.displayName}, {status: 'connected', botUserId: String(BOT), botName: 'garden_aux_bot', displayName: 'garden_aux_bot'});
  assert.equal(secrets()[`aux.channel.v1.u0.${made.id}.telegram.bot`], TOKEN, 'the token is in the secure store, not the row');
  // Its commands are registered as it connects, so Telegram's menu offers them (channels-telegram.md).
  await until(() => calls.some(([method]) => method === 'setMyCommands'), 'the bot commands');
  assert.deepEqual(calls.find(([method]) => method === 'setMyCommands')[1].commands.map(entry => entry.command), ['model', 'effort', 'sessions', 'usage', 'new']);

  // The stranger's message comes in by polling: no approver yet, so they are told to ask the owner.
  await until(() => sent().length >= 1, 'the pairing challenge');
  assert.deepEqual(sent()[0].slice(0, 2), ['send', String(STRANGER.id)]);
  assert.match(sent()[0][2], /the bot owner can approve your pairing request in Aux under Settings > Channels > bot settings > Pairing\./);
  const [request] = await caller.channels.pairing.list({...A, connectionId: made.id});
  assert.equal(request.senderId, String(STRANGER.id));

  await caller.channels.pairing.approve({...A, requestId: request.id});
  await until(() => sent().some(([kind, , text]) => kind === 'edit' && /you now have access/.test(text)), 'the approval');
  assert.deepEqual((await caller.channels.principals.list({...A, connectionId: made.id})).map(principal => principal.senderId), [String(STRANGER.id)]);

  assert.deepEqual(await caller.channels.connections.remove({...A, connectionId: made.id}), {success: true});
  assert.equal(secrets()[`aux.channel.v1.u0.${made.id}.telegram.bot`], undefined, 'the token is cleared');
  const stopped = polls;
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.ok(polls <= stopped + 1, 'polling stopped');
});
