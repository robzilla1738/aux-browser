import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {agentRecords, normaliseRecord} from '../src/agent/record.ts';

/** A boundary that records its calls and can be closed or lose ownership. */
function recordingBoundary() {
  const calls = [];
  let refusal;
  return {
    calls,
    refuse(code) { refusal = code; },
    assertOwner() { calls.push('owner'); if (refusal) throw new Error(refusal); },
    sync(write) { calls.push('sync'); if (refusal) throw new Error(refusal); return write(); },
  };
}

function setUp() {
  const home = mkdtempSync(path.join(tmpdir(), 'aux-agent-record-')), boundary = recordingBoundary();
  const accountFolder = id => path.join(home, 'u', String(id)), sharedFolder = () => path.join(home, 'agent-shared', 'agent');
  return {home, boundary, accountFolder, sharedFolder, records: agentRecords({accountFolder, sharedFolder, boundary}), done: () => rmSync(home, {recursive: true, force: true})};
}

function png(width, height, extra = 0) {
  const bytes = Buffer.alloc(33 + extra);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'latin1');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}
const dataUrl = bytes => `data:image/png;base64,${bytes.toString('base64')}`;

test('normalising: unknown values to defaults, and a name from when the agent had one is not read (2026-11-30)', () => {
  assert.deepEqual(normaliseRecord('damaged'), {version: 3, avatarRevision: '', setupCompleted: false, cookieBanners: 'reject', replyStyle: 'balanced',
    revision: 0, homeSessionId: null, promptStamps: {}});
  const old = normaliseRecord({version: 2, name: 'Otto', style: 'x', proactivity: 'y', homePrompt: 'z', avatarRevision: 'ABC', setupCompleted: 'yes', cookieBanners: 'accept',
    replyStyle: 'loud', revision: 1.5, homeSessionId: '', promptStamps: []});
  assert.deepEqual(old, {version: 3, avatarRevision: '', setupCompleted: false, cookieBanners: 'accept', replyStyle: 'balanced', revision: 0, homeSessionId: null, promptStamps: {}});
  assert.equal('name' in normaliseRecord({version: 3, name: 'Juno'}), false, 'a chosen name is not read');
});

test('every write asserts ownership and runs inside the boundary; shared fields go to the shared file, the rest to the account', () => {
  const {boundary, records, accountFolder, sharedFolder, done} = setUp();
  try {
    const record = records.update(0, {name: ' Robo ', cookieBanners: 'ask', replyStyle: 'nope', setupCompleted: true});
    assert.deepEqual(boundary.calls, ['owner', 'sync']);
    assert.equal('name' in record, false, 'a name is not taken');
    assert.equal(record.cookieBanners, 'ask');
    assert.equal(record.replyStyle, 'balanced', 'an unknown value is ignored');
    assert.equal(record.revision, 1);
    const shared = JSON.parse(readFileSync(path.join(sharedFolder(), 'agent.json'), 'utf8'));
    assert.deepEqual(Object.keys(shared).sort(), ['avatarRevision', 'cookieBanners', 'replyStyle', 'revision', 'setupCompleted', 'version']);
    const accountFile = path.join(accountFolder(0), 'agent', 'agent.json');
    assert.equal(statSync(accountFile).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(accountFile)).mode & 0o777, 0o700);
    records.setAskChat(0, 'chat-1');
    assert.equal(records.read(0).homeSessionId, 'chat-1');
    assert.equal(records.read(0).revision, 1, 'the ask chat is not a change to the agent');
    assert.equal(records.read(1).cookieBanners, 'ask', 'another account sees the shared fields');
    assert.equal(records.read(1).homeSessionId, null, 'but not this account\'s chat');
    assert.equal(records.view(records.read(0), false).homeSessionId, null, 'an unusable chat is not shown');
    assert.equal(records.view(records.read(0), true).isDefault, true, 'no picture: the default look');

    boundary.calls.length = 0;
    records.writeTaskFile(path.join(accountFolder(0), 'task', 'SOUL.md'), 'be kind');
    assert.deepEqual(boundary.calls, ['owner', 'sync']);
    assert.equal(readFileSync(path.join(accountFolder(0), 'task', 'SOUL.md'), 'utf8'), 'be kind');
  } finally {
    done();
  }
});

test('a closed boundary or a lost owner refuses the write and leaves the files as they were', () => {
  const {boundary, records, sharedFolder, accountFolder, done} = setUp();
  try {
    records.update(0, {replyStyle: 'concise'});
    boundary.refuse('AUX_BROKER_CLOSED');
    assert.throws(() => records.update(0, {replyStyle: 'detailed'}), /AUX_BROKER_CLOSED/);
    assert.throws(() => records.writeTaskFile(path.join(accountFolder(0), 'task', 'AGENTS.md'), 'x'), /AUX_BROKER_CLOSED/);
    assert.throws(() => records.clearAvatar(0), /AUX_BROKER_CLOSED/);
    boundary.refuse('AUX_BROKER_OWNER_CHANGED');
    assert.throws(() => records.setAvatar(0, dataUrl(png(8, 8))), /AUX_BROKER_OWNER_CHANGED/);
    assert.equal(JSON.parse(readFileSync(path.join(sharedFolder(), 'agent.json'), 'utf8')).replyStyle, 'concise');
    assert.equal(existsSync(path.join(accountFolder(0), 'task', 'AGENTS.md')), false);
    assert.equal(existsSync(path.join(sharedFolder(), 'avatar.png')), false);
  } finally {
    done();
  }
});

test('the avatar: PNG checks and their words, the revision from its sha256, clearing it', () => {
  const {records, done} = setUp();
  try {
    assert.throws(() => records.setAvatar(0, 'data:image/jpeg;base64,AAAA'), {message: 'The avatar must be a PNG image.'});
    assert.throws(() => records.setAvatar(0, dataUrl(Buffer.from('not a png at all, really not'))), {message: 'The avatar must be a PNG image.'});
    assert.throws(() => records.setAvatar(0, dataUrl(png(8, 8, 768 * 1024))), {message: 'The avatar image is too large.'});
    assert.throws(() => records.setAvatar(0, dataUrl(png(1025, 8))), {message: 'The avatar image size is not supported.'});
    const image = png(64, 64), record = records.setAvatar(0, dataUrl(image));
    assert.equal(record.avatarRevision, createHash('sha256').update(image).digest('hex').slice(0, 16));
    assert.equal(record.revision, 1);
    assert.equal(records.avatarDataUrl(1), dataUrl(image), 'one avatar for every account');
    assert.equal(records.view(record, false).isDefault, false);
    const cleared = records.clearAvatar(0);
    assert.equal(cleared.avatarRevision, '');
    assert.equal(cleared.revision, 2);
    assert.equal(records.avatarDataUrl(0), null);
    assert.equal(records.view(cleared, false).isDefault, true);
  } finally {
    done();
  }
});

test('migration: an account record with no shared file moves its shared fields and old avatar; a damaged file reads as defaults', () => {
  const {records, accountFolder, sharedFolder, done} = setUp();
  try {
    const own = path.join(accountFolder(4), 'agent');
    mkdirSync(own, {recursive: true});
    writeFileSync(path.join(own, 'agent.json'), JSON.stringify({version: 2, name: 'Otto', homeSessionId: 'h', replyStyle: 'concise', revision: 7, avatarRevision: '0123456789abcdef'}));
    writeFileSync(path.join(own, 'avatar.png'), png(4, 4));
    const record = records.read(4);
    assert.equal(record.homeSessionId, 'h');
    assert.equal(record.replyStyle, 'concise');
    assert.equal(record.revision, 7);
    assert.deepEqual(readFileSync(path.join(sharedFolder(), 'avatar.png')), png(4, 4));
    assert.equal('name' in JSON.parse(readFileSync(path.join(sharedFolder(), 'agent.json'), 'utf8')), false, 'the old name is not carried over');
    writeFileSync(path.join(sharedFolder(), 'agent.json'), '{broken');
    assert.equal(records.read(4).replyStyle, 'balanced');
    assert.equal(records.read(4).revision, 0);
  } finally {
    done();
  }
});
