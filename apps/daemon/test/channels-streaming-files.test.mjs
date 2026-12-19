// tests: Channels live edit-based streaming (75–300ms coalescing),
// outbound file/screenshot collection & upload (`postFiles` across Slack/Telegram/Discord),
// and `postDirect` delivery.
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {collectOutboundArtifacts, loadOutboundFilesFromPaths} from '../src/channels/attachments.ts';
import {createOutbox} from '../src/channels/outbox.ts';
import {createPipeline} from '../src/channels/pipeline.ts';
import {uploadFilesViaAdapter} from '../src/channels/platforms.ts';
import {createChannels} from '../src/channels/runtime.ts';
import {STATE_DDL} from '../src/data/schema/ddl.ts';

function makeDb() {
  const db = new DatabaseSync(':memory:');
  for (const statement of STATE_DDL) db.exec(statement);
  db.prepare("INSERT INTO channel_connections (id, platform, display_name, enabled) VALUES ('c1', 'telegram', 'Telegram', 1)").run();
  return db;
}

function makeHarness(t, {platform = 'telegram', streamCoalesceMs = 75, failInterimEdit = false} = {}) {
  const db = makeDb();
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'aux-w3-chan-'));
  t.after(() => { rmSync(tempRoot, {recursive: true, force: true}); db.close(); });
  const log = [];
  let nextMsg = 0;
  let editFailedOnce = false;
  const transport = {
    platform,
    async post(to, body) {
      const messageId = `m${++nextMsg}`;
      log.push(['post', to.transportThreadId, body.markdown, messageId]);
      return {messageId};
    },
    async edit(to, messageId, body) {
      if (failInterimEdit && !editFailedOnce) {
        editFailedOnce = true;
        throw new Error('429 rate limited');
      }
      log.push(['edit', to.transportThreadId, messageId, body.markdown]);
    },
    async postFiles(to, files, markdown) {
      log.push(['postFiles', to.transportThreadId, files.map(file => ({filename: file.filename, mimeType: file.mimeType, size: file.data.byteLength})), markdown]);
    },
    async addReaction(to, messageId, emoji) { log.push(['react', messageId, emoji]); },
    async removeReaction(to, messageId, emoji) { log.push(['unreact', messageId, emoji]); },
    async setTyping() { log.push(['typing']); },
    async clearTyping() { log.push(['typing-clear']); },
  };
  const chats = new Map();
  const rowsByChat = new Map();
  let runHook = async () => {};
  const principals = new Map([['u-owner', {canApprovePairing: true}]]);
  const outbox = createOutbox({database: () => db, transport: () => transport, closing: () => false, onRetry: () => {}});
  const host = {
    database: () => db,
    streamCoalesceMs,
    store: {
      getConnection: () => ({id: 'c1', platform, enabled: true, configJson: {projectId: null}, botUserId: 'b1', botName: 'AuxBot'}),
      getConnectionPolicy: () => ({dm: {access: 'everyone'}, group: {access: 'everyone', requireMention: false}, delivery: {whileRunning: 'steer', interruptCommands: ['/stop'], debounceMs: 0}}),
      getPrincipal: (_accountId, _connId, senderId) => principals.get(senderId),
      listPrincipals: () => [{senderId: 'u-owner', displayName: 'Owner', canApprovePairing: true}],
      upsertPrincipal: () => {},
      setPrincipalPairingApproval: () => {},
    },
    chats: {
      get: (_accountId, id) => chats.get(id),
      insert: (_accountId, opts) => {
        const id = `chat-${chats.size + 1}`;
        db.prepare("INSERT INTO sessions (id, cwd, status, created_at, updated_at) VALUES (?, ?, 'idle', unixepoch(), unixepoch())").run(id, tempRoot);
        chats.set(id, {id, status: 'idle', ...opts});
        rowsByChat.set(id, []);
        return {id};
      },
      update: (_accountId, id, fields) => Object.assign(chats.get(id) ?? {}, fields),
      getByChannelRouteKey: () => undefined,
      listAllMessageRows: (_accountId, id) => [...(rowsByChat.get(id) ?? [])],
    },
    server: {
      begin: async (_accountId, id, messages) => {
        chats.get(id).status = 'running';
        await runHook(id, messages);
        chats.get(id).status = 'idle';
      },
      steer: async () => {},
      interruptSteer: async () => {},
      waitForIdle: async () => {},
      isRunning: () => false,
      acceptsSteering: async () => false,
      resolveSuspension: async () => {},
      rejectSuspension: async () => {},
    },
    models: () => ({listAvailable: async () => []}),
    usage: async () => [],
    defaultModel: () => ({provider: 'openai', modelId: 'gpt-5'}),
    answersOnlyModel: async () => ({provider: 'openai', modelId: 'gpt-5'}),
    frame: input => String(input.text ?? ''),
    context: () => ({kind: 'channel-context', text: 'ctx', metadata: {}}),
    attachments: {folder: (_accountId, chatId) => path.join(tempRoot, chatId), awaited: fn => fn()},
    approvalScope: () => 'scope',
    notify: async () => {},
    logger: {warn: (message, fields) => { log.push(['warn', message, fields?.error instanceof Error ? fields.error.message : fields?.error]); }},
  };
  const pipeline = createPipeline(host, outbox, () => transport);
  t.after(async () => { await pipeline.close(); await outbox.close(); });
  return {
    db, tempRoot, log, transport, chats, rowsByChat, pipeline, outbox,
    setRunHook: fn => { runHook = fn; },
    sendInbound: (text, {senderId = 'u-owner', messageId = `in-${Date.now()}`} = {}) => {
      pipeline.acceptInboundEvent({
        accountId: 0, connectionId: 'c1', platform, receivedAt: Date.now(),
        conversation: {transportThreadId: `${platform}:t1`, transportChannelId: `${platform}:t1`, kind: 'direct', isThread: false},
        sender: {id: senderId, displayName: senderId === 'u-owner' ? 'Owner' : 'Guest', isBot: false},
        message: {id: messageId, text, mention: {addressed: true, reason: 'native'}, mentions: []},
        attachments: [],
      });
    },
  };
}

test('live edit-based preview streaming coalesces deltas into one post + in-place edits and finalizes on the same message', async t => {
  const h = makeHarness(t, {streamCoalesceMs: 75, failInterimEdit: true});
  h.setRunHook(async chatId => {
    h.pipeline.handleSessionEvent(0, chatId, {type: 'message_start', message: {role: 'assistant', content: []}});
    h.pipeline.handleSessionEvent(0, chatId, {type: 'message_update', assistantMessageEvent: {type: 'text_delta', delta: 'First '}});
    h.pipeline.handleSessionEvent(0, chatId, {type: 'message_update', assistantMessageEvent: {type: 'text_delta', delta: 'chunk.'}});
    await new Promise(resolve => setTimeout(resolve, 110));
    // Trigger a second coalesced edit (which transiently fails once via failInterimEdit, then recovers cleanly).
    h.pipeline.handleSessionEvent(0, chatId, {type: 'message_update', assistantMessageEvent: {type: 'text_delta', delta: ' Second chunk.'}});
    await new Promise(resolve => setTimeout(resolve, 110));
    // Trigger a third coalesced edit that succeeds.
    h.pipeline.handleSessionEvent(0, chatId, {type: 'message_update', assistantMessageEvent: {type: 'text_delta', delta: ' Third chunk.'}});
    await new Promise(resolve => setTimeout(resolve, 110));
    h.rowsByChat.get(chatId).push({msg: {role: 'assistant', content: [{type: 'text', text: 'First chunk. Second chunk. Third chunk. Done!'}]}});
  });
  h.sendInbound('Stream please');
  await new Promise(resolve => setTimeout(resolve, 25));
  await h.pipeline.settled();

  const posts = h.log.filter(([kind]) => kind === 'post');
  const edits = h.log.filter(([kind]) => kind === 'edit');
  assert.equal(posts.length, 1, `streaming posts exactly ONE platform message; log=${JSON.stringify(h.log)}`);
  assert.equal(posts[0][2], 'First chunk.');
  assert.ok(edits.length >= 2, `expected coalesced preview edit + final edit, got ${JSON.stringify(edits)}`);
  assert.ok(edits.every(([, , msgId]) => msgId === posts[0][3]), 'all edits target the original preview message');
  assert.equal(edits.at(-1)[3], 'First chunk. Second chunk. Third chunk. Done!');
  const outboxRows = h.db.prepare('SELECT state, attempt_count FROM channel_outbox').all();
  assert.equal(outboxRows.length, 1);
  assert.equal(outboxRows[0].state, 'sent');
  assert.equal(outboxRows[0].attempt_count, 0, 'best-effort interim edit failure does not burn retry attempts');
});

test('outbound artifacts and tool-result screenshots upload via postFiles and replace uploaded links with clean badges', async t => {
  const h = makeHarness(t, {platform: 'slack', streamCoalesceMs: 300});
  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  h.setRunHook(async chatId => {
    const folder = path.join(h.tempRoot, chatId);
    mkdirSync(path.join(folder, 'artifacts'), {recursive: true});
    writeFileSync(path.join(folder, 'artifacts/fix.diff'), '--- a/app.ts\n+++ b/app.ts\n+ok\n');
    writeFileSync(path.join(h.tempRoot, 'secret-outside.txt'), 'nope');
    h.rowsByChat.get(chatId).push(
      {msg: {role: 'toolResult', toolName: 'browser_screenshot', content: [{type: 'image', data: pngBytes.toString('base64'), mimeType: 'image/png'}]}},
      {msg: {role: 'assistant', content: [{type: 'text', text: 'Here is the patch: [fix.diff](artifacts/fix.diff)\nMissing file line: [gone](tmp/missing.txt)\nTraversal: [bad](artifacts/../../secret-outside.txt)'}]}},
    );
  });
  h.sendInbound('Fix it and attach diff');
  await new Promise(resolve => setTimeout(resolve, 25));
  await h.pipeline.settled();

  const posts = h.log.filter(([kind]) => kind === 'post');
  const fileUploads = h.log.filter(([kind]) => kind === 'postFiles');
  assert.equal(posts.length, 1);
  assert.match(posts[0][2], /Here is the patch: 📎 fix\.diff/);
  assert.doesNotMatch(posts[0][2], /missing\.txt/, 'non-uploaded local link line is still stripped');
  assert.doesNotMatch(posts[0][2], /secret-outside/, 'path traversal link is stripped and never uploaded');
  assert.equal(fileUploads.length, 1);
  assert.deepEqual(fileUploads[0][2].map(file => file.filename).sort(), ['fix.diff', 'screenshot-1.png']);
});

test('unpaired senders never trigger outbound disk file uploads', async t => {
  const h = makeHarness(t, {platform: 'telegram', streamCoalesceMs: 300});
  h.setRunHook(async chatId => {
    const folder = path.join(h.tempRoot, chatId);
    mkdirSync(path.join(folder, 'artifacts'), {recursive: true});
    writeFileSync(path.join(folder, 'artifacts/report.txt'), 'private');
    h.rowsByChat.get(chatId).push({msg: {role: 'assistant', content: [{type: 'text', text: 'Answer\n[report](artifacts/report.txt)'}]}});
  });
  h.sendInbound('Give me files', {senderId: 'u-stranger'});
  await new Promise(resolve => setTimeout(resolve, 25));
  await h.pipeline.settled();

  assert.equal(h.log.filter(([kind]) => kind === 'postFiles').length, 0);
  const posts = h.log.filter(([kind]) => kind === 'post');
  assert.equal(posts[0][2], 'Answer');
});

test('uploadFilesViaAdapter handles Slack/Discord batches and Telegram caption limit + per-file fallback', async () => {
  const calls = [];
  const slackAdapter = {postMessage: async (threadId, msg) => { calls.push(['slack', threadId, msg]); return {id: 's1'}; }};
  await uploadFilesViaAdapter('slack', slackAdapter, 'slack:C1:ts1', [{data: Buffer.from('hello'), filename: 'a.txt', mimeType: 'text/plain'}], 'Summary');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][2].markdown, 'Summary');
  assert.equal(calls[0][2].files.length, 1);

  const tgCalls = [];
  let failBatch = true;
  const tgAdapter = {
    postMessage: async (threadId, msg) => {
      if (failBatch && msg.files.length > 1) { failBatch = false; throw new Error('Bad Request: media group unsupported'); }
      tgCalls.push([threadId, msg.markdown ?? '', msg.files.map(file => file.filename)]);
      return {id: 't1'};
    },
  };
  await uploadFilesViaAdapter('telegram', tgAdapter, 'telegram:123', [
    {data: Buffer.from('one'), filename: 'one.png', mimeType: 'image/png'},
    {data: Buffer.from('two'), filename: 'two.diff', mimeType: 'text/x-diff'},
  ], 'x'.repeat(1200));
  assert.equal(tgCalls.length, 2, 'fell back to per-file uploads on media group failure');
  assert.equal(tgCalls[0][1].length, 1000, 'Telegram caption truncated safely to <= 1000 chars');
  assert.deepEqual(tgCalls[0][2], ['one.png']);
  assert.equal(tgCalls[1][1], '');
  assert.deepEqual(tgCalls[1][2], ['two.diff']);
});

test('collectOutboundArtifacts + loadOutboundFilesFromPaths enforce root containment and postDirect chunks + uploads', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aux-w3-direct-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  mkdirSync(path.join(dir, 'artifacts'), {recursive: true});
  const filePath = path.join(dir, 'artifacts/log.txt');
  writeFileSync(filePath, 'build green');

  const scanned = await collectOutboundArtifacts('See [log](artifacts/log.txt)', [], dir);
  assert.equal(scanned.files.length, 1);
  assert.ok(scanned.uploadedRefs.has('artifacts/log.txt'));

  const loaded = await loadOutboundFilesFromPaths([filePath, '/etc/hosts'], [dir]);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].filename, 'log.txt');

  const db = makeDb();
  t.after(() => db.close());
  const posted = [];
  const channels = createChannels({
    database: () => db,
    store: {listConnections: () => [], updateConnection: () => {}, getConnection: () => undefined, getConnectionPolicy: () => ({}), getPrincipal: () => undefined, listPrincipals: () => [], upsertPrincipal: () => {}, setPrincipalPairingApproval: () => {}, insertConnection: () => {}, setConnectionPolicy: () => {}},
    chats: {}, server: {}, models: () => ({}), usage: async () => [], defaultModel: () => undefined, answersOnlyModel: async () => undefined,
    frame: () => '', context: () => ({kind: '', text: '', metadata: {}}), attachments: {folder: () => dir, awaited: fn => fn()},
    approvalScope: () => '', notify: async () => {}, logger: {warn: () => {}}, connectionConfigValid: () => true, onStop: () => {},
  });
  channels.hook.registerChannelRuntime(0, 'c1', {
    platform: 'discord',
    post: async (_to, body) => { posted.push(['post', body.markdown.length]); return {messageId: `d${posted.length}`}; },
    edit: async () => {},
    postFiles: async (_to, files) => { posted.push(['files', files.length]); },
  });
  const res = await channels.postDirect(0, {connectionId: 'c1', transportThreadId: 'discord:g1:ch1'}, `${'Line of update.\n'.repeat(180)}End.`, loaded);
  assert.ok(res.messageIds.length >= 2, 'Discord direct post chunks >2000 chars');
  assert.equal(res.uploadedFiles, 1);
  assert.equal(posted.at(-1)[0], 'files');
});
