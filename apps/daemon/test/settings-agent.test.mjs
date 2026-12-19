import assert from 'node:assert/strict';
import {readFileSync, rmSync} from 'node:fs';
import path from 'node:path';
import {deflateSync} from 'node:zlib';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon(), api = await server.running.api();
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
const A = {accountId: 0};
after(() => server.close());

/** A 2 × 2 PNG, as a data URL. */
function png() {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]), length = Buffer.alloc(4), crc = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    let c = ~0;
    for (const byte of body) for (let k = 0, x = (c ^ byte) & 0xff; k < 8; k++) x = x & 1 ? 0xedb88320 ^ (x >>> 1) : x >>> 1, k === 7 && (c = (c >>> 8) ^ x);
    crc.writeUInt32BE(~c >>> 0);
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0), header.writeUInt32BE(2, 4), header[8] = 8, header[9] = 2;
  const rows = Buffer.alloc(2 * (1 + 2 * 3));
  const file = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
  return `data:image/png;base64,${file.toString('base64')}`;
}

test("the agent: Aux's own, with no name to set; its settings changed, its picture set and cleared", async () => {
  const first = await caller.settings.agentGet(A);
  assert.deepEqual([first.name, first.isDefault, first.homeSessionId], [undefined, true, null]);
  const changed = await caller.settings.agentUpdate({...A, replyStyle: 'concise', setupCompleted: true});
  assert.deepEqual([changed.name, changed.replyStyle, changed.setupCompleted, changed.isDefault], [undefined, 'concise', true, true]);
  assert.equal((await caller.settings.agentUpdate({...A, name: 'Juno'})).name, undefined, 'a name is not taken');
  const pictured = await caller.settings.agentSetAvatar({...A, dataUrl: png()});
  assert.match(pictured.avatarRevision, /^[0-9a-f]{16}$/);
  assert.match((await caller.settings.agentAvatar({...A, revision: pictured.avatarRevision})).dataUrl, /^data:image\/png;base64,/);
  await assert.rejects(caller.settings.agentSetAvatar({...A, dataUrl: 'data:image/png;base64,AAAA'}), {code: 'BAD_REQUEST'});
  assert.equal((await caller.settings.agentClearAvatar(A)).avatarRevision, '');
  assert.equal((await caller.settings.agentAvatar({...A, revision: 'x'})).dataUrl, null);
});

test("the agent's own chat: a kept chat becomes it and is titled Aux; once set it stays", async () => {
  const chat = await caller.sessions.create({...A, title: 'Scratch'});
  const view = await caller.settings.agentSetHome({...A, sessionId: chat.id});
  assert.equal(view.homeSessionId, chat.id);
  assert.equal((await caller.sessions.get({...A, sessionId: chat.id})).title, 'Aux');
  assert.equal((await caller.settings.agentSetHome({...A, sessionId: 'another'})).homeSessionId, chat.id, 'once set, it stays');
});

test('a context file: AGENTS.md written to the account\'s task folder and read back', async () => {
  assert.deepEqual(await caller.settings.writeContextFile({...A, fileName: 'AGENTS.md', content: '# Agent Rules\n\nShow prices in EUR.\n'}), {success: true});
  const task = server.running.daemon.data.paths.accountTaskRoot(0);
  assert.equal(readFileSync(path.join(task, 'AGENTS.md'), 'utf8'), '# Agent Rules\n\nShow prices in EUR.\n');
  assert.equal((await caller.settings.readContextFile({...A, fileName: 'AGENTS.md'})).content, '# Agent Rules\n\nShow prices in EUR.\n');
});

test("the browser's chats feed carries Aux, its home chat and picture, and the picture route serves it", async () => {
  const {avatarRevision, homeSessionId} = await caller.settings.agentSetAvatar({...A, dataUrl: png()});
  assert.deepEqual((await server.authorized('GET', '/session/for-chrome/chats?accountId=0')).body.agent,
    {name: 'Aux', homeSessionId, status: 'idle', avatarRevision, workingTargets: []});
  const picture = await server.authorized('GET', '/agent/for-chrome/avatar?accountId=0');
  assert.deepEqual([picture.status, picture.type, picture.headers['cache-control']], [200, 'image/png', 'no-store']);
  await caller.settings.agentClearAvatar(A);
  assert.equal((await server.authorized('GET', '/agent/for-chrome/avatar?accountId=0')).status, 404);
});

test('a revision whose picture file is gone is no revision: the view and the route agree', async () => {
  await caller.settings.agentSetAvatar({...A, dataUrl: png()});
  rmSync(path.join(server.running.daemon.config.controlHome, 'agent-shared', 'agent', 'avatar.png'));
  assert.equal((await caller.settings.agentGet(A)).avatarRevision, '');
  assert.equal((await server.authorized('GET', '/agent/for-chrome/avatar?accountId=0')).status, 404);
});

test("the agent's status: a question or approval from any chat, working only for a chat the person started and sees", async () => {
  const database = server.running.daemon.data.stateDb(0).$client;
  const parent = await caller.sessions.create({...A, title: 'Mine'}), child = await caller.sessions.create({...A, title: 'Helper'});
  const routine = await caller.sessions.create({...A, title: 'Nightly run'});
  database.prepare('UPDATE sessions SET parent_id = ? WHERE id = ?').run(parent.id, child.id);
  database.prepare("UPDATE sessions SET routine_id = 'nightly' WHERE id = ?").run(routine.id);
  const set = (id, status, suspension = null) => database.prepare('UPDATE sessions SET status = ?, suspension = ? WHERE id = ?')
    .run(status, suspension && JSON.stringify(suspension), id);
  // A rename announces the change, so the feed is built again from what the rows now say.
  const status = async () => {
    await caller.sessions.update({...A, sessionId: parent.id, title: `Mine ${Math.random()}`});
    return (await server.authorized('GET', '/session/for-chrome/chats?accountId=0')).body.agent.status;
  };
  set(child.id, 'running'), set(routine.id, 'running');
  assert.equal(await status(), 'idle', "a sub-chat's or a routine's run is not the agent at work for the person");
  set(routine.id, 'suspended', {id: 'q1', kind: 'ask-user-question', request: {questions: [{question: 'Which branch?'}]}});
  assert.equal(await status(), 'awaiting-answer', "a routine run's question still waits on the person");
  set(child.id, 'suspended', {id: 'a1', kind: 'approval', toolCallId: 't1', request: {}});
  assert.equal(await status(), 'awaiting-approval', "and a sub-chat's approval, first");
  set(child.id, 'idle'), set(routine.id, 'idle'), set(parent.id, 'running');
  assert.equal(await status(), 'running');
  set(parent.id, 'idle');
});
