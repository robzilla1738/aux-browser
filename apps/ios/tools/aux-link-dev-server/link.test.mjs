import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { LinkRejected, RemoteError, connectLink, newIdentity } from './client.mjs';
import { startLinkServer } from './link-server.mjs';
import { FrameDecoder, encodeFrame, invitationURL, open, parseInvitation, seal } from './protocol.mjs';

describe('protocol primitives', () => {
  it('splits frames across arbitrary chunk boundaries', () => {
    const stream = Buffer.concat([encodeFrame('one'), encodeFrame('two'), encodeFrame('three')]);
    const decoder = new FrameDecoder();
    const frames = [];
    for (const byte of stream) frames.push(...decoder.push(Buffer.from([byte])));
    assert.deepEqual(frames.map(String), ['one', 'two', 'three']);
  });

  it('rejects zero and oversized lengths', () => {
    assert.throws(() => new FrameDecoder().push(Buffer.from([0, 0, 0, 0])));
    assert.throws(() => new FrameDecoder().push(Buffer.from([0, 0x80, 0, 1])));
  });

  it('only opens a frame at its own counter', () => {
    const key = crypto.randomBytes(32);
    const frame = seal(key, 7, 'hi');
    assert.equal(open(key, 7, frame).toString(), 'hi');
    assert.throws(() => open(key, 8, frame));
  });

  it('round-trips invitation URLs', () => {
    const invite = {
      macID: 'abc', name: 'Taylor’s Mac & co', publicKey: Buffer.concat([Buffer.from([4]), crypto.randomBytes(64)]),
      secret: crypto.randomBytes(32), hosts: ['192.168.1.2', 'mac.local'], port: 21530,
    };
    const parsed = parseInvitation(invitationURL(invite));
    assert.equal(parsed.name, invite.name);
    assert.deepEqual(parsed.hosts, invite.hosts);
    assert.deepEqual(parsed.secret, invite.secret);
  });
});

describe('dev server', () => {
  let server;
  let stateDir;
  const identity = newIdentity('Test Phone');

  before(async () => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aux-link-test-'));
    server = await startLinkServer({ port: 0, host: '127.0.0.1', stateDir, bonjour: false, turnPacingMs: 2, log: () => {} });
  });

  after(async () => {
    await server.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  const pairWith = (url, who = identity) => {
    const invite = parseInvitation(url);
    return connectLink({ port: server.port, mode: 'pair', identity: who, macPublicKey: invite.publicKey, secret: invite.secret, expectedMacID: invite.macID });
  };
  const resume = (who = identity) => connectLink({ port: server.port, mode: 'resume', identity: who, macPublicKey: server.publicKey, expectedMacID: server.macID });

  it('rejects resume from a phone it has never paired with', async () => {
    await assert.rejects(resume(), LinkRejected);
  });

  it('pairs once per invitation, then resumes', async () => {
    const url = server.newInvitation();
    assert.ok(server.hosts.includes('127.0.0.1'));
    const link = await pairWith(url);
    assert.equal(link.welcome.type, 'welcome');
    assert.ok(link.welcome.capabilities.includes('agent'));
    assert.equal(server.phones.length, 1);
    link.close();

    await assert.rejects(pairWith(url, newIdentity('Second Phone')), LinkRejected);

    const again = await resume();
    assert.deepEqual(await again.request('ping'), {});
    again.close();
  });

  it('rejects a wrong pairing secret', async () => {
    const url = server.newInvitation();
    const invite = parseInvitation(url);
    await assert.rejects(
      connectLink({ port: server.port, mode: 'pair', identity: newIdentity('Mallory'), macPublicKey: invite.publicKey, secret: crypto.randomBytes(32) }),
      /didn't match/,
    );
  });

  it('serves a snapshot and pushes changes after tabs.open', async () => {
    const link = await resume();
    const snapshot = await link.request('state.snapshot');
    assert.equal(snapshot.spaces.length, 3);
    assert.ok(snapshot.tabs.length >= 8);
    assert.match(snapshot.tabs[0].lastActiveAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);

    assert.deepEqual(await link.request('state.subscribe', { since: snapshot.revision }), {});
    const { id } = await link.request('tabs.open', { url: 'https://example.com/', spaceID: 'space-research' });
    const pushed = await link.nextEvent((e) => e.event === 'state.snapshot');
    assert.equal(pushed.data.revision, snapshot.revision + 1);
    assert.ok(pushed.data.tabs.some((t) => t.id === id && t.spaceID === 'space-research' && t.isActive));

    await assert.rejects(link.request('tabs.close', { id: 'nope' }), (e) => e instanceof RemoteError && e.code === 'not_found');
    await assert.rejects(link.request('no.such.method'), (e) => e.code === 'bad_request');
    const favicon = await link.request('favicon.get', { url: 'https://github.com/' });
    assert.equal(Buffer.from(favicon.png, 'base64').subarray(1, 4).toString(), 'PNG');
    link.close();
  });

  it('runs an agent turn that asks for approval', async () => {
    const link = await resume();
    const { chatID, turnID } = await link.request('agent.chat.send', { text: 'Please buy the blue one', chatID: null });
    const forTurn = (kind) => (e) => e.event === 'agent.turn' && e.data.turnID === turnID && (!kind || e.data.kind === kind);

    const started = await link.nextEvent(forTurn());
    assert.equal(started.data.kind, 'toolStarted');
    const approval = await link.nextEvent(forTurn('approval'));
    assert.equal(approval.data.chatID, chatID);
    assert.deepEqual(await link.request('agent.approval.respond', { id: approval.data.approval.id, allow: true }), {});
    await link.nextEvent(forTurn('done'));

    const messages = await link.request('agent.chat.messages', { chatID });
    assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant']);
    assert.match(messages[1].text, /dev server/);
    assert.match(messages[1].text, /Approved/);
    link.close();
  });

  it('keeps routines and runs one now', async () => {
    const link = await resume();
    assert.ok(link.welcome.capabilities.includes('routines'));
    const created = await link.request('routines.create', {
      name: 'Morning briefing', prompt: 'Tech news', rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=7;BYMINUTE=0',
      details: { kind: 'briefing', brief: 'Tech news' },
    });
    assert.equal(created.status, 'active');
    assert.match(created.nextRunAt, /T\d\d:\d\d:00Z$/);
    assert.ok([1, 2, 3, 4, 5].includes(new Date(created.nextRunAt).getDay()));
    await assert.rejects(link.request('routines.create', { name: 'x', prompt: 'y', rrule: 'FREQ=YEARLY' }), (e) => e.code === 'bad_request');

    const paused = await link.request('routines.update', { id: created.id, status: 'paused' });
    assert.equal(paused.nextRunAt, null);
    const { chatID } = await link.request('routines.run', { id: created.id });
    assert.deepEqual((await link.request('agent.chat.messages', { chatID })).map((m) => m.role), ['user', 'assistant']);
    assert.ok((await link.request('routines.list')).some((r) => r.id === created.id && r.lastRunAt));

    assert.deepEqual(await link.request('routines.delete', { id: created.id }), {});
    await assert.rejects(link.request('routines.delete', { id: created.id }), (e) => e.code === 'not_found');
    link.close();
  });

  it('drops the connection on a frame that fails to open', async () => {
    const link = await resume();
    await link.request('ping');
    link.sendRaw(Buffer.from('not a valid sealed frame at all'));
    await link.closed;
  });

  it('refuses a revoked phone', async () => {
    server.revoke(identity.phoneID);
    await assert.rejects(resume(), LinkRejected);
  });
});
