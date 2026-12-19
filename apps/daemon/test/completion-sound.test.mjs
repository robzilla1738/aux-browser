import assert from 'node:assert/strict';
import {mkdirSync, readdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon(), api = await server.running.api();
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
const A = {accountId: 0};
const sounds = path.join(server.running.daemon.data.paths.accountRoot(0), 'sounds');
const base64 = text => Buffer.from(text).toString('base64');
after(() => server.close());

test('a sound is set, read back, replaced and reset', async () => {
  assert.equal(await caller.settings.getCompletionSound(A), null);
  const set = await caller.settings.setCompletionSound({...A, fileName: '/Users/x/Music/  Ding.MP3 ', mimeType: 'audio/mp3', data: base64('one')});
  assert.equal(set.settings.completionSound.customFileName, 'Ding.MP3');
  assert.deepEqual(await caller.settings.getCompletionSound(A), {fileName: 'Ding.MP3', mimeType: 'audio/mpeg', data: base64('one')});
  await caller.settings.setCompletionSound({...A, fileName: 'chime.wav', mimeType: 'audio/x-wav', data: base64('two')});
  assert.deepEqual(readdirSync(sounds), ['chime.wav']);
  const reset = await caller.settings.resetCompletionSound(A);
  assert.equal(reset.settings.completionSound.customFileName, undefined);
  assert.deepEqual([readdirSync(sounds), await caller.settings.getCompletionSound(A)], [[], null]);
});

test('a sound accepted on its type alone reads back with that type', async () => {
  await caller.settings.setCompletionSound({...A, fileName: 'bell', mimeType: 'audio/ogg', data: base64('ring')});
  assert.deepEqual(readdirSync(sounds), ['bell.ogg']);
  assert.deepEqual(await caller.settings.getCompletionSound(A), {fileName: 'bell', mimeType: 'audio/ogg', data: base64('ring')});
});

test('refusals keep the sound there was', async () => {
  await caller.settings.setCompletionSound({...A, fileName: 'keep.m4a', mimeType: 'audio/x-m4a', data: base64('kept')});
  const refused = [
    [{fileName: '..', mimeType: 'audio/wav', data: base64('x')}, 'Sound file name is invalid.'],
    [{fileName: 'song.flac', mimeType: 'audio/flac', data: base64('x')}, 'Use a WAV, MP3, M4A, AAC, OGG, or WebM file.'],
    [{fileName: 'quiet.wav', mimeType: 'audio/wav', data: '===='}, 'Sound file is empty.'],
    [{fileName: 'long.wav', mimeType: 'audio/wav', data: Buffer.alloc(524_289).toString('base64')}, 'Sound file must be 512 KB or smaller.'],
  ];
  for (const [input, message] of refused) await assert.rejects(caller.settings.setCompletionSound({...A, ...input}), {code: 'BAD_REQUEST', message});
  assert.equal((await caller.settings.getCompletionSound(A)).fileName, 'keep.m4a');
  // Exactly 512 KB is allowed.
  await caller.settings.setCompletionSound({...A, fileName: 'full.aac', mimeType: 'audio/aac', data: Buffer.alloc(524_288).toString('base64')});
  assert.deepEqual(readdirSync(sounds), ['full.aac']);
});

test("the old single file named `completion` is renamed to the setting's name", async () => {
  await caller.settings.resetCompletionSound(A);
  await caller.settings.set({...A, key: 'completionSound', value: {enabled: true, customFileName: 'old.webm'}});
  mkdirSync(sounds, {recursive: true});
  writeFileSync(path.join(sounds, 'completion'), 'legacy');
  assert.deepEqual(await caller.settings.getCompletionSound(A), {fileName: 'old.webm', mimeType: 'audio/webm', data: base64('legacy')});
  assert.deepEqual(readdirSync(sounds), ['old.webm']);
  await caller.settings.set({...A, key: 'completionSound', value: {enabled: true, customFileName: 'gone.wav'}});
  assert.equal(await caller.settings.getCompletionSound(A), null);
});
