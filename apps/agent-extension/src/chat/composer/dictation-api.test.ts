// The browser's dictation as the composer calls it: a browser that takes a vocabulary always gets a list, so a chat without
// a Project's words does not send the omitted argument that 702's browser refused ("Invalid dictation vocabulary").
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {browserDictation, createConfiguredDictation, DEFAULT_DICTATION_PREFS, dictationParts, encodeFloat32WavBase64, resampleToTargetRate} from './dictation-api.ts';

test('WAV boundaries preserve every input sample, including a partial last second', () => {
  const limit = (24 * 1024 * 1024 - 44) / 2;
  const second = new Float32Array(16_000);
  for (const count of [limit - 1, limit, limit + 1, limit * 2]) {
    const chunks = [...Array(Math.floor(count / second.length)).fill(second), second.subarray(0, count % second.length)];
    const parts = dictationParts(chunks, 16_000);
    assert.equal(parts.length, count <= limit ? 1 : 2);
    const sizes = parts.map(part => part.reduce((n, chunk) => n + chunk.length, 0));
    assert.ok(sizes.every(size => size <= limit && size > 0));
    assert.equal(sizes.reduce((a, b) => a + b), count);
  }
});

test('long dictation retries only the failed part and finishes the transcript in order', async () => {
  let capture!: {onaudioprocess?: (event: {inputBuffer: {getChannelData(): Float32Array}}) => void};
  const descriptors = ['navigator', 'AudioContext'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  const mediaDevices = {enumerateDevices: async () => [], getUserMedia: async () => ({getAudioTracks: () => [], getTracks: () => []})};
  class Context {
    sampleRate = 16_000;
    createMediaStreamSource() { return {connect() {}, disconnect() {}}; }
    createScriptProcessor() { return capture = {...this.createMediaStreamSource(), onaudioprocess: undefined}; }
    createGain() { return {...this.createMediaStreamSource(), gain: {value: 1}}; }
    close() {}
  }
  const starts: number[] = [];
  try {
    Object.defineProperty(globalThis, 'navigator', {value: {mediaDevices}, configurable: true});
    Object.defineProperty(globalThis, 'AudioContext', {value: Context, configurable: true});
    const api = createConfiguredDictation({getPrefs: () => DEFAULT_DICTATION_PREFS, loadDaemon: async () => ({
      binding: async () => ({accountId: 1}),
      query: async () => ({config: {stt: {mode: 'custom', custom: {baseUrl: 'https://example.invalid'}}}}),
      async mutate(_method: string, {audioBase64}: {audioBase64: string}) {
        const wav = Buffer.from(audioBase64.slice(0, 64), 'base64');
        assert.ok(wav.readUInt32LE(40) + 44 <= 24 * 1024 * 1024);
        starts.push(wav.readInt16LE(44));
        if (starts.length === 2) throw new Error('Try again');
        return {text: ['first', '', 'second', 'third'][starts.length - 1]};
      },
    }) as never});
    await api.start();
    for (const amplitude of [0.1, 0.2, 0.3]) {
      const data = new Float32Array(16_000).fill(amplitude);
      for (let i = 0; i < 600; i++) capture.onaudioprocess!({inputBuffer: {getChannelData: () => data}});
    }
    await assert.rejects(api.stop(), /Try again/);
    const transcript = {text: 'first second third', alreadyCleaned: true};
    assert.deepEqual(await Promise.all([api.retry!(), api.retry!()]), [transcript, transcript]);
    assert.equal(starts.length, 4);
    assert.equal(starts[1], starts[2]);
  } finally {
    for (const [name, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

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
