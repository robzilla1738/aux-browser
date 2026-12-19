// Writes that went around the write boundary (the switch path's step 3): the completion sound and the drive.db folder now
// go through the `write` they are given (the boundary's `sync`), and a refusal there stops them.
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {completionSounds} = await import(new URL('../src/agent/completion-sound.ts', import.meta.url).href);
const {driveState, openDriveDb} = await import(new URL('../src/data/drive-state.ts', import.meta.url).href);
const root = mkdtempSync(path.join(os.tmpdir(), 'aux-boundary-'));
after(() => rmSync(root, {recursive: true, force: true}));
const counting = () => {
  const calls = [];
  return {calls, write: work => (calls.push(1), work())};
};
const closed = () => { throw new Error('AUX_BROKER_CLOSED'); };

test('a completion sound is written, replaced and removed through the boundary; a closed boundary writes nothing', () => {
  const {calls, write} = counting(), folder = path.join(root, 'sounds');
  const sounds = completionSounds(() => folder, write);
  sounds.write(0, {fileName: 'ding.wav', mimeType: 'audio/wav', data: Buffer.from('RIFF').toString('base64')});
  sounds.write(0, {fileName: 'dong.wav', mimeType: 'audio/wav', data: Buffer.from('RIFF').toString('base64')});
  assert.ok(calls.length >= 3, 'the write, the old file\'s removal and the new write');
  assert.ok(existsSync(path.join(folder, 'dong.wav')) && !existsSync(path.join(folder, 'ding.wav')));
  const refused = completionSounds(() => path.join(root, 'refused'), closed);
  assert.throws(() => refused.write(0, {fileName: 'x.wav', mimeType: 'audio/wav', data: Buffer.from('RIFF').toString('base64')}), /AUX_BROKER_CLOSED/);
  assert.ok(!existsSync(path.join(root, 'refused')));
});

test('drive.db\'s folder is made through the boundary', () => {
  const {calls, write} = counting(), file = path.join(root, 'drive', 'u', '0', 'drive.db');
  const database = openDriveDb(file, at => new DatabaseSync(at), write);
  database.close();
  assert.equal(calls.length, 1);
  assert.throws(() => openDriveDb(path.join(root, 'other', 'drive.db'), at => new DatabaseSync(at), closed), /AUX_BROKER_CLOSED/);
});


test('large Drive merge bases and conflicts round-trip in SQLite parts and clean up on replacement', () => {
  const database = openDriveDb(path.join(root, 'parts', 'drive.db'), at => new DatabaseSync(at));
  try {
    const state = driveState(database), file = 'skills/user/large.bin', bytes = Buffer.alloc(9 * 1024 ** 2, 42);
    const rows = () => database.prepare('SELECT count(*) AS count FROM local_file_parts').get().count;
    state.setMergeBase(file, 'base', bytes);
    state.addConflict(file, 'remote', bytes);
    assert.equal(rows(), 6);
    assert.equal(state.mergeBase(file).sha256, 'base');
    assert.deepEqual(Buffer.from(state.mergeBase(file).bytes), bytes);
    assert.deepEqual(Buffer.from(state.conflict(file).localBytes), bytes);
    state.setMergeBase(file, 'new', Buffer.from('small'));
    assert.equal(rows(), 3);
    assert.equal(Buffer.from(state.mergeBase(file).bytes).toString(), 'small');
    state.removeConflict(file);
    state.deleteMergeBase(file);
    assert.equal(rows(), 0);
  } finally { database.close(); }
});
