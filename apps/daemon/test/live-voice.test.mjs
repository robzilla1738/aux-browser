import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {mkdtempDisposable} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {cleanSpokenCommand, formatLiveVoiceError, liveVoice, voiceChannel} from '../src/computer/live-voice.ts';
import {patchSpeechConfig} from '../src/speech/config.ts';
import {parseWavPcm} from '../src/speech/preprocess.ts';

function microphone(voice) {
  const replies = [];
  const {receive, cancel} = voiceChannel(voice, data => replies.push(data));
  const id = randomUUID();
  return {
    replies, cancel,
    start: () => receive({event: 'voice', id}),
    interrupt: () => receive({event: 'cancelTranscription'}),
    mute: () => receive({event: 'mute'}),
    say: data => receive({event: 'transcribe', id: randomUUID(), microphone: id, ...data}),
  };
}

test('the active account’s Dictation settings clean each final and cannot reroute a live clip', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'aux-live-voice-'));
  const daemon = {config: {controlHome: home.path}};
  patchSpeechConfig(daemon, {stt: {mode: 'system', language: 'en-US'}}, 3);
  patchSpeechConfig(daemon, {stt: {mode: 'custom'}}, 1);
  const mic = microphone(liveVoice(daemon, undefined, 3, () => {}));
  await mic.start();
  assert.equal(mic.replies[0].language, 'en-US');
  await mic.say({rawText: 'Um, open Calendar'});
  await mic.say({rawText: 'Actually open Notes'});
  assert.deepEqual(mic.replies.slice(1).map(r => r.text), ['Open Calendar', 'Actually open Notes']);
  patchSpeechConfig(daemon, {stt: {mode: 'custom'}}, 3);
  await mic.say({rawText: 'Scroll down'});
  assert.equal(mic.replies.at(-1).failed, true);
});

const pcm = Buffer.from(new Int16Array(8000).fill(3200).buffer).toString('base64');

test('Custom uses the saved model and language and sends one WAV per utterance', async t => {
  const clips = [];
  const endpoint = createServer(async (request, response) => {
    const chunks = [];
    for await (const bytes of request) chunks.push(bytes);
    clips.push({url: request.url, data: Buffer.concat(chunks).toString('latin1')});
    response.writeHead(200, {'content-type': 'application/json'});
    response.end(JSON.stringify({text: 'Um, press Tab'}));
  });
  await new Promise(resolve => endpoint.listen(0, '127.0.0.1', resolve));
  t.after(() => endpoint.close());
  await using home = await mkdtempDisposable(join(tmpdir(), 'aux-live-custom-'));
  const daemon = {config: {controlHome: home.path}};
  const baseUrl = 'http://127.0.0.1:' + endpoint.address().port + '/v1';
  patchSpeechConfig(daemon, {stt: {mode: 'custom', custom: {baseUrl, language: 'fr', model: 'my-instance'}}}, 2);
  const mic = microphone(liveVoice(daemon, undefined, 2, () => {}));
  await mic.start();
  await mic.say({pcm});
  assert.equal(mic.replies.at(-1).text, 'Press Tab');
  assert.equal(clips[0].url, '/v1/audio/transcriptions');
  assert.match(clips[0].data, /my-instance/);
  assert.match(clips[0].data, /name="language"\r\n\r\nfr/);
  assert.match(clips[0].data, /RIFF/);
  assert.ok(!JSON.stringify(mic.replies).includes(baseUrl));
  await mic.say({rawText: 'Unsolicited text'});
  assert.equal(mic.replies.at(-1).failed, true);
  await mic.say({pcm: Buffer.alloc(16000).toString('base64')});
  assert.equal(mic.replies.at(-1).text, '');
  assert.equal(clips.length, 1);
});

for (const mode of ['local', 'local-cli']) test(mode + ' passes 16 kHz PCM and drops stale results after correction, mute and close', async () => {
  const calls = [];
  const mic = microphone({
    selection: async () => ({mode, language: 'es'}),
    transcribe: async (selection, input, signal) => {
      const pending = Promise.withResolvers();
      calls.push({signal, pending, selection, wav: parseWavPcm(Buffer.from(input.audioBase64, 'base64'))});
      return pending.promise;
    },
  });
  await mic.start();
  for (const interrupt of [mic.interrupt, mic.mute, mic.cancel]) {
    const result = mic.say({pcm});
    await new Promise(resolve => setImmediate(resolve));
    const current = calls.at(-1);
    assert.equal(current.selection.mode, mode);
    assert.equal(current.wav.sampleRate, 16000);
    assert.equal(current.wav.pcm.length, 8000);
    await interrupt();
    assert.ok(current.signal.aborted);
    current.pending.resolve('Old command');
    await result;
    await mic.start();
  }
  assert.ok(mic.replies.every(r => r.command === 'liveVoice'));
});

test('voiceChannel runs multiple utterances concurrently without cancelling earlier in-flight clips', async () => {
  const calls = [];
  const mic = microphone({
    selection: async () => ({mode: 'local', language: 'en'}),
    transcribe: async (_selection, input, signal) => {
      const pending = Promise.withResolvers();
      assert.ok(input.pcm16 instanceof Int16Array);
      assert.equal(input.sampleRate, 16000);
      assert.equal(input.pcm16.length, 8000);
      calls.push({signal, pending});
      return pending.promise;
    },
  });
  await mic.start();

  const first = mic.say({pcm});
  const second = mic.say({pcm});
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(calls.length, 2);
  assert.equal(calls[0].signal.aborted, false, 'utterance #2 must not abort utterance #1');
  assert.equal(calls[1].signal.aborted, false);

  // Resolve out-of-order: both replies arrive cleanly with their own ids.
  calls[1].pending.resolve('Second command');
  calls[0].pending.resolve('First command');
  await Promise.all([first, second]);

  const transcripts = mic.replies.filter(r => r.command === 'liveTranscript');
  assert.deepEqual(transcripts.map(r => [r.text, r.failed]), [
    ['Second command', false],
    ['First command', false],
  ]);

  // Explicit cancelTranscription aborts all in-flight clips while keeping the mic open for the next utterance.
  const third = mic.say({pcm});
  const fourth = mic.say({pcm});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 4);
  await mic.interrupt();
  assert.equal(calls[2].signal.aborted, true);
  assert.equal(calls[3].signal.aborted, true);
  calls[2].pending.resolve('Dropped 3');
  calls[3].pending.resolve('Dropped 4');
  await Promise.all([third, fourth]);

  const fifth = mic.say({pcm});
  await new Promise(resolve => setImmediate(resolve));
  calls[4].pending.resolve('After interrupt');
  await fifth;
  assert.equal(mic.replies.at(-1).text, 'After interrupt');
  assert.equal(mic.replies.at(-1).failed, false);
});

test('cleanSpokenCommand and liveVoice.cleanSpoken clean 1-hop System commands synchronously using cached config', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'aux-live-clean-'));
  const daemon = {config: {controlHome: home.path}};
  patchSpeechConfig(daemon, {stt: {mode: 'system', stripFillers: true, applyCorrections: true}}, 4);

  let current = true;
  const voice = liveVoice(daemon, undefined, 4, () => {
    if (!current) throw new Error('Session changed');
  });

  assert.equal(cleanSpokenCommand(daemon, 4, 'Um, [BLANK_AUDIO] open Calendar'), 'Open Calendar');
  assert.equal(voice.cleanSpoken('Set timeout to 5000 scratch that 10000'), 'Set timeout to 10000');
  assert.equal(voice.cleanSpokenCommand('Thank you'), 'Thank you');
  await voice.prewarm();

  patchSpeechConfig(daemon, {stt: {stripFillers: false, applyCorrections: false}}, 4);
  assert.equal(cleanSpokenCommand(daemon, 4, 'Um, set to 5 scratch that 10'), 'Um, set to 5 scratch that 10');

  current = false;
  assert.throws(() => voice.cleanSpoken('Open Calendar'), /Session changed/);
});

test('voiceChannel isolates a rejecting prewarm without unhandled rejection or breaking mic start', async () => {
  let prewarmCalls = 0;
  const mic = microphone({
    selection: async () => ({mode: 'system', language: 'en-US'}),
    transcribe: async (_selection, input) => input.rawText,
    prewarm: async () => {
      prewarmCalls++;
      throw new Error('prewarm boom');
    },
  });
  await mic.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(prewarmCalls, 1);
  assert.equal(mic.replies[0].command, 'liveVoice');
  assert.equal(mic.replies[0].mode, 'system');
});

test('voiceChannel buffers >14s continuation chunks (more: true) and transcribes one concatenated utterance', async () => {
  const seenLengths = [];
  const mic = microphone({
    selection: async () => ({mode: 'custom', language: 'en', custom: {baseUrl: 'http://127.0.0.1:9999/v1', model: 'whisper-1', language: 'en'}}),
    transcribe: async (_selection, input) => {
      seenLengths.push(input.pcm16.length);
      return 'Long dictation combined cleanly';
    },
  });
  await mic.start();

  const utteranceId = randomUUID();
  const part1 = Buffer.from(new Int16Array(8000).fill(1500).buffer).toString('base64');
  const part2 = Buffer.from(new Int16Array(6000).fill(2000).buffer).toString('base64');
  await mic.say({id: utteranceId, pcm: part1, more: true});
  assert.equal(seenLengths.length, 0, 'intermediate chunk must not trigger transcription');
  await mic.say({id: utteranceId, pcm: part2, more: false});
  assert.deepEqual(seenLengths, [14_000]);
  assert.equal(mic.replies.at(-1).id, utteranceId);
  assert.equal(mic.replies.at(-1).text, 'Long dictation combined cleanly');
  assert.equal(mic.replies.at(-1).failed, false);

  // Empty final tail after more:true flushes buffered chunks cleanly.
  const tailId = randomUUID();
  await mic.say({id: tailId, pcm: part1, more: true});
  await mic.say({id: tailId, more: false});
  assert.deepEqual(seenLengths, [14_000, 8000]);

  // Also supports #36 chunkIndex/final rollover chunks (including empty final tail when chunkIndex > 0).
  const indexedId = randomUUID();
  await mic.say({id: indexedId, pcm: part1, chunkIndex: 0, final: false});
  await mic.say({id: indexedId, pcm: part2, chunkIndex: 1, final: false});
  await mic.say({id: indexedId, chunkIndex: 2, final: true});
  assert.deepEqual(seenLengths, [14_000, 8000, 14_000]);

  // Mute clears buffered partials without emitting a transcript.
  const cancelledId = randomUUID();
  await mic.say({id: cancelledId, pcm: part1, chunkIndex: 0, final: false});
  await mic.mute();
  await mic.start();
  await mic.say({id: cancelledId, chunkIndex: 1, final: true});
  assert.equal(mic.replies.at(-1).failed, true);
  assert.equal(seenLengths.length, 3);
});

test('liveVoice hot-refreshes benign config tweaks, pre-checks missing Custom URL, and returns sanitized actionable errors', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'aux-live-errors-'));
  const daemon = {config: {controlHome: home.path}};

  // Missing custom baseUrl fails cleanly on voice start with actionable message.
  patchSpeechConfig(daemon, {stt: {mode: 'custom', custom: {baseUrl: ''}}}, 5);
  const badMic = microphone(liveVoice(daemon, undefined, 5, () => {}));
  await badMic.start();
  assert.equal(badMic.replies[0].command, 'liveTranscript');
  assert.equal(badMic.replies[0].failed, true);
  assert.match(badMic.replies[0].text, /Settings › Voice/);

  // Benign config tweaks (stripFillers) hot-refresh without killing the active mic.
  patchSpeechConfig(daemon, {stt: {mode: 'system', stripFillers: true}}, 6);
  const liveMic = microphone(liveVoice(daemon, undefined, 6, () => {}));
  await liveMic.start();
  patchSpeechConfig(daemon, {stt: {stripFillers: false}}, 6);
  await liveMic.say({rawText: 'Um, open Calendar'});
  assert.equal(liveMic.replies.at(-1).failed, false);
  assert.equal(liveMic.replies.at(-1).text, 'Um, open Calendar');

  // formatLiveVoiceError strips full URLs and secret tokens.
  const sanitized = formatLiveVoiceError(new Error('401 from https://secret.example.com/v1/audio?key=abc Bearer sk-1234567890abcd'));
  assert.ok(sanitized.includes('secret.example.com'));
  assert.ok(!sanitized.includes('https://secret.example.com'));
  assert.ok(!sanitized.includes('sk-1234567890abcd'));
});

test('spoken corrections retain command intent after default dictation cleanup', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'aux-live-voice-'));
  const daemon = {config: {controlHome: home.path}};
  const {parseLiveIntent} = await import('../src/computer/live-intent.ts');
  const voice = liveVoice(daemon, undefined, 3, () => {});
  const mic = microphone(voice);
  await mic.start();
  for (const rawText of ['Scratch that.', 'Never mind!', 'Cancel', 'Stop watching', 'Stop', 'Actually, make that Dallas', 'Scratch that, click Back']) {
    await mic.say({rawText});
    const expected = parseLiveIntent(rawText);
    assert.deepEqual(parseLiveIntent(mic.replies.at(-1).text), expected, rawText);
    assert.deepEqual(parseLiveIntent(voice.cleanSpoken(rawText)), expected, rawText);
  }
});
