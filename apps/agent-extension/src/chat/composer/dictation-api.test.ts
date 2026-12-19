// The browser's dictation as the composer calls it: a browser that takes a vocabulary always gets a list, so a chat without
// a Project's words does not send the omitted argument that 702's browser refused ("Invalid dictation vocabulary").
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {browserDictation, createConfiguredDictation, encodeFloat32WavBase64, resampleToTargetRate} from './dictation-api.ts';

const browser = (acceptsVocabulary: boolean | undefined | Error) => {
  const calls: unknown[][] = [];
  const api = browserDictation({
    startDictation: (...args: unknown[]) => (calls.push(args), Promise.resolve()),
    getDictationProgress: () => acceptsVocabulary instanceof Error ? Promise.reject(acceptsVocabulary) : Promise.resolve(acceptsVocabulary === undefined ? {} : {acceptsVocabulary}),
    stopDictation: () => Promise.resolve(''),
  })!;
  return {api, calls};
};

test('a browser that takes a vocabulary gets the Project\'s words, or an empty list when there are none', async () => {
  const {api, calls} = browser(true);
  await api.start(['Aux', 'Ghostty']);
  await api.start([]);
  await api.start(undefined);
  assert.deepEqual(calls, [[['Aux', 'Ghostty']], [[]], [[]]]);
});

test('a browser that does not take one is called without an argument', async () => {
  const {api, calls} = browser(undefined);
  await api.start(['Aux']);
  assert.deepEqual(calls, [[]]);
  assert.equal(browserDictation({}), undefined, 'no dictation where the browser has none');
});

test('a browser whose progress cannot be read is still given a list, never the omitted argument', async () => {
  const {api, calls} = browser(new Error('No dictation session'));
  await api.start(undefined);
  await api.start(['Aux']);
  assert.deepEqual(calls, [[[]], [['Aux']]]);
});

test('up to 100 terms are passed through, and a legacy browser capping at 50 falls back once to the first 50', async () => {
  const hundred = Array.from({length: 100}, (_, index) => `Term${index + 1}`);
  const modern = browser(true);
  await modern.api.start(hundred);
  assert.deepEqual(modern.calls, [[hundred]]);

  const legacyCalls: unknown[][] = [];
  const legacy = browserDictation({
    startDictation: (words: readonly string[]) => {
      legacyCalls.push([words]);
      return words.length > 50 ? Promise.reject(new Error('Invalid dictation vocabulary')) : Promise.resolve();
    },
    getDictationProgress: () => Promise.resolve({acceptsVocabulary: true}),
    stopDictation: () => Promise.resolve(''),
  })!;
  await legacy.start(hundred);
  assert.deepEqual(legacyCalls, [[hundred], [hundred.slice(0, 50)]]);

  // Other errors or <=50-term errors still propagate without masking.
  const failing = browserDictation({
    startDictation: () => Promise.reject(new Error('Microphone permission denied')),
    getDictationProgress: () => Promise.resolve({acceptsVocabulary: true}),
    stopDictation: () => Promise.resolve(''),
  })!;
  await assert.rejects(() => failing.start(hundred), /Microphone permission denied/);
});

test('resampleToTargetRate anti-aliases 48 kHz -> 16 kHz cleanly without folding 12 kHz into speech band', () => {
  const srcRate = 48_000;
  const durationSec = 0.25;
  const n = srcRate * durationSec;

  // 1 kHz in-band speech tone passes with near-unity amplitude.
  const speechTone = new Float32Array(n);
  for (let i = 0; i < n; i++) speechTone[i] = Math.sin((2 * Math.PI * 1000 * i) / srcRate);
  const resampledSpeech = resampleToTargetRate(speechTone, srcRate, 16_000);
  let speechPeak = 0;
  for (let i = 64; i < resampledSpeech.length - 64; i++) speechPeak = Math.max(speechPeak, Math.abs(resampledSpeech[i]!));
  assert.ok(speechPeak > 0.92, `expected 1 kHz tone to pass cleanly, got peak=${speechPeak}`);

  // 12 kHz above-Nyquist tone (>8 kHz) must be heavily attenuated (nearest-neighbor would alias at amplitude 1.0!).
  const aliasTone = new Float32Array(n);
  for (let i = 0; i < n; i++) aliasTone[i] = Math.sin((2 * Math.PI * 12_000 * i) / srcRate);
  const resampledAlias = resampleToTargetRate(aliasTone, srcRate, 16_000);
  let aliasPeak = 0;
  for (let i = 64; i < resampledAlias.length - 64; i++) aliasPeak = Math.max(aliasPeak, Math.abs(resampledAlias[i]!));
  assert.ok(aliasPeak < 0.02, `expected 12 kHz tone to be attenuated >34 dB, got peak=${aliasPeak}`);

  // Encoded WAV header carries 16 kHz mono 16-bit PCM.
  const wav = Buffer.from(encodeFloat32WavBase64([speechTone], srcRate, 16_000), 'base64');
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wav.readUInt32LE(24), 16_000);
});

test('createConfiguredDictation honors system fallback and refuses silent fallback when Custom URL is missing', async () => {
  const fallbackStarts: unknown[] = [];
  const fallback = {
    start: async (v?: readonly string[]) => { fallbackStarts.push(v); },
    progress: async () => ({listening: true, level: 0.2}),
    stop: async () => ({text: 'from macOS'}),
  };

  const systemDaemon = {
    binding: async () => ({accountId: 0}),
    query: async () => ({config: {stt: {mode: 'system', modelId: 'parakeet-tdt-0.6b-v3', custom: {baseUrl: ''}}}, runtime: {installed: false}, catalog: {stt: []}}),
  } as never;
  const sysApi = createConfiguredDictation({loadDaemon: async () => systemDaemon, fallback});
  await sysApi.start(['Aux']);
  assert.equal(fallbackStarts.length, 1);
  assert.deepEqual(await sysApi.stop(), {text: 'from macOS'});

  const missingCustomDaemon = {
    binding: async () => ({accountId: 0}),
    query: async () => ({config: {stt: {mode: 'custom', modelId: 'parakeet-tdt-0.6b-v3', custom: {baseUrl: ''}}}, runtime: {installed: false}, catalog: {stt: []}}),
  } as never;
  const customApi = createConfiguredDictation({loadDaemon: async () => missingCustomDaemon, fallback});
  await assert.rejects(() => customApi.start(), /Custom transcription URL/);
  assert.equal(fallbackStarts.length, 1, 'must never silently fall back to macOS when Custom mode is selected');
});

test('a custom recorder releases the microphone if audio setup fails, and can retry after permission is granted', async () => {
  const properties = new Map(['navigator', 'AudioContext'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  let allowed = false, wired = false, stopped = 0, closed = 0, fallbackStarts = 0;
  const stream = {getAudioTracks: () => [], getTracks: () => [{stop: () => stopped++}]};
  const mediaDevices = {
    enumerateDevices: async () => [{kind: 'audioinput', deviceId: '', label: ''}],
    getUserMedia: async ({audio}: MediaStreamConstraints) => {
      assert.equal(Object.hasOwn(audio as object, 'deviceId'), false, 'an unlabelled microphone has no usable device ID');
      if (!allowed) throw new DOMException('Permission dismissed', 'NotAllowedError');
      return stream;
    },
  };
  const node = {connect() {}, disconnect() {}, gain: {value: 1}};
  class FakeAudioContext {
    createMediaStreamSource() {
      if (!wired) throw new Error('Device disconnected');
      return node;
    }
    createScriptProcessor() { return node; }
    createGain() { return node; }
    close() { closed++; }
  }
  try {
    Object.defineProperty(globalThis, 'navigator', {value: {mediaDevices}, configurable: true});
    Object.defineProperty(globalThis, 'AudioContext', {value: FakeAudioContext, configurable: true});
    const api = createConfiguredDictation({
      loadDaemon: async () => ({
        binding: async () => ({accountId: 1}),
        query: async () => ({config: {stt: {mode: 'custom', custom: {baseUrl: 'http://localhost'}}}}),
      }) as never,
      fallback: {start: async () => fallbackStarts++, stop: async () => '', progress: async () => ({})},
    });
    await assert.rejects(api.start(), /System Settings/);
    allowed = true;
    await assert.rejects(api.start(), /Device disconnected/);
    assert.deepEqual([stopped, closed], [1, 1]);
    wired = true;
    await api.start();
    assert.equal((await api.progress()).listening, true);
    api.discard!();
    assert.deepEqual([stopped, closed, fallbackStarts, (await api.progress()).listening], [2, 2, 0, false]);
  } finally {
    for (const [name, property] of properties) {
      if (property) Object.defineProperty(globalThis, name, property);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
