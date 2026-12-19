// Tests for daemon speech preprocessing, downloadable sherpa-onnx model manager, Kokoro OOV lexicon,
// per-account speech config & Keychain credentials, custom OpenAI-compatible TTS/STT endpoints,
// macOS local synthesis, VAD silence trimming, filler stripping, spoken self-corrections, and mic ranking.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {create as createSpeechNamespace} from '../namespaces/speech.ts';
import {createCore} from '../trpc/core.ts';
import {ALL_SPEECH_MODELS, findSpeechModel, KOKORO_VOICES, PARAKEET_V3_LANGUAGES, SHERPA_RUNTIME_SPEC, STT_MODELS, TTS_MODELS, type SpeechModelSpec} from './catalog.ts';
import {
  buildCustomAudioAuthHeaders,
  connectedProviderForAudioUrl,
  DEFAULT_SPEECH_CONFIG,
  extractHttpErrorMessage,
  formatEndpointHttpError,
  normalizeIsoLanguageCode,
  normalizeSpeechConfig,
  patchSpeechConfig,
  readSpeechConfig,
  registerSpeechCredentialManager,
  resolveOpenAiAudioUrl,
  resolveSpeechApiKey,
  SPEECH_STT_CREDENTIAL_ID,
  SPEECH_TTS_CREDENTIAL_ID,
  writeSpeechConfig,
} from './config.ts';
import {transcribeVoiceNote} from '../channels/transcribe.ts';
import {buildKokoroOovLexiconFile, englishWordToKokoroPhones, expandTextForKokoro} from './lexicon.ts';
import {
  buildSpeechCatalogView,
  cancelSpeechModelDownload,
  deleteSpeechModel,
  getSpeechDiskUsage,
  installedModelPaths,
  modelDirOf,
  speechRoot,
  startSpeechModelDownload,
} from './models.ts';
import {encodeWavPcm, estimateWordSpans, latexToSpeech, parseWavPcm, prepareForSpeech} from './preprocess.ts';
import {
  applySpokenCorrections,
  cleanTranscriptText,
  cleanTranscriptTextSync,
  filterSttHallucinations,
  normalizeSpeechPcm,
  parseSherpaOfflineJson,
  rankMicrophones,
  removeDcOffset,
  stripFillerWords,
  testCustomSttEndpoint,
  transcribeAudio,
  transcribeWithCustomOpenAi,
  trimSilencePcm,
} from './stt.ts';
import {
  assertLoopbackUrl,
  clearWhisperHealthCache,
  disposeWarmStt,
  findSafePython3,
  isWhisperServerRecentlyHealthy,
  prewarmStt,
  probeWhisperServer,
  transcribePcmWithWarmSherpa,
  transcribeWithWhisperServer,
} from './warm-stt.ts';
import {
  alignmentCharsToWords,
  discoverPiperModels,
  listLocalTtsEngines,
  macOsVoiceOrDefault,
  parseMacOsVoices,
  synthesizeSpeech,
  testCustomTtsEndpoint,
} from './tts.ts';

function fakeDaemon(cacheHome: string, extra?: {controlHome?: string; agentCliHome?: string}): Daemon {
  return {
    config: {
      cacheHome,
      controlHome: extra?.controlHome ?? cacheHome,
      ...(extra?.agentCliHome ? {agentCliHome: extra.agentCliHome} : {}),
    } as Daemon['config'],
  } as Daemon;
}

test('latexToSpeech converts fractions, powers, roots, and Greek symbols cleanly', () => {
  assert.equal(latexToSpeech('\\frac{a}{b} + x^2 = \\sqrt{y}'), 'a over b plus x squared equals square root of y');
  assert.equal(latexToSpeech('\\alpha \\leq \\beta \\implies \\infty'), 'alpha less than or equal to beta infinity');
  assert.equal(latexToSpeech('x^{n+1} - a_i'), 'x to the power of n plus 1 minus a sub i');
});

test('prepareForSpeech skips fenced code blocks by default, reads LaTeX math, and tracks offsets', () => {
  const md = 'Compute $\\frac{x}{2}$ now.\n\n```ts\nconst hidden = 42;\n```\n\nCheck [the guide](https://example.com) next.';
  const skipped = prepareForSpeech(md);
  assert.equal(skipped.skippedCodeBlocks, 1);
  assert.ok(!skipped.spokenText.includes('hidden'));
  assert.ok(skipped.spokenText.includes('x over 2'));
  assert.ok(skipped.spokenText.includes('the guide'));
  assert.ok(!skipped.spokenText.includes('https://example.com'));
  assert.ok(skipped.words.every(word => word.startOffset >= 0 && word.endOffset > word.startOffset && word.endOffset <= md.length));

  const included = prepareForSpeech(md, {skipCodeBlocks: false});
  assert.equal(included.skippedCodeBlocks, 0);
  assert.ok(included.spokenText.includes('hidden'));
});

test('WAV encode/decode round-trip and audio-guided word alignment spans', () => {
  const sampleRate = 16_000;
  const pcm = new Int16Array(sampleRate); // 1 second
  // Put speech energy between 200ms and 800ms.
  for (let i = Math.floor(sampleRate * 0.2); i < Math.floor(sampleRate * 0.8); i++) {
    pcm[i] = Math.round(Math.sin((i / sampleRate) * 2 * Math.PI * 300) * 12_000);
  }
  const wav = encodeWavPcm(pcm, sampleRate);
  const parsed = parseWavPcm(wav);
  assert.ok(parsed);
  assert.equal(parsed.sampleRate, sampleRate);
  assert.equal(parsed.durationMs, 1000);
  const prepared = prepareForSpeech('Hello world, testing alignment.');
  const spans = estimateWordSpans(prepared.words, parsed.durationMs, parsed.pcm, parsed.sampleRate);
  assert.equal(spans.length, 4);
  assert.ok(spans[0]!.startMs >= 150 && spans[0]!.startMs <= 220);
  assert.ok(spans.at(-1)!.endMs >= 780 && spans.at(-1)!.endMs <= 840);
  for (let i = 1; i < spans.length; i++) {
    assert.ok(spans[i]!.startMs >= spans[i - 1]!.startMs);
  }
});

test('alignmentCharsToWords maps ElevenLabs character timings onto spoken words', () => {
  const prepared = prepareForSpeech('Fast local speech');
  const text = 'Fast local speech';
  const chars = [...text];
  const starts = chars.map((_, idx) => idx * 0.05);
  const ends = chars.map((_, idx) => (idx + 1) * 0.05);
  const spans = alignmentCharsToWords(prepared.words, {
    characters: chars,
    character_start_times_seconds: starts,
    character_end_times_seconds: ends,
  });
  assert.deepEqual(spans.map(s => [s.word, s.startMs, s.endMs]), [
    ['Fast', 0, 200],
    ['local', 250, 500],
    ['speech', 550, 850],
  ]);
});

test('trimSilencePcm strips leading and trailing silence and flags silence-only clips', () => {
  const sampleRate = 16_000;
  const silent = new Int16Array(sampleRate);
  const silentResult = trimSilencePcm(silent, sampleRate);
  assert.equal(silentResult.hadSpeech, false);
  assert.equal(silentResult.pcm.length, 0);

  // 1s silence + 0.5s speech + 1s silence = 2.5s total
  const clip = new Int16Array(Math.floor(sampleRate * 2.5));
  for (let i = sampleRate; i < Math.floor(sampleRate * 1.5); i++) {
    clip[i] = Math.round(Math.sin((i / sampleRate) * 2 * Math.PI * 240) * 14_000);
  }
  const trimmed = trimSilencePcm(clip, sampleRate, {padMs: 100});
  assert.equal(trimmed.hadSpeech, true);
  assert.ok(trimmed.trimmedStartMs >= 800 && trimmed.trimmedStartMs <= 960);
  assert.ok(trimmed.trimmedEndMs >= 800 && trimmed.trimmedEndMs <= 960);
  assert.ok(trimmed.pcm.length < clip.length * 0.45);
});

test('stripFillerWords and applySpokenCorrections clean transcripts accurately', async () => {
  assert.equal(stripFillerWords('Um, we should, uh, check the the build logs, erm, now.'), 'We should, check the build logs, now.');
  assert.equal(stripFillerWords('Like, open the terminal please.'), 'Open the terminal please.');

  assert.deepEqual(applySpokenCorrections('Set timeout to 5000 scratch that 10000'), {
    text: 'Set timeout to 10000',
    corrections: 1,
  });
  assert.deepEqual(applySpokenCorrections('Open settings. Delete the branch, never mind, keep it'), {
    text: 'Open settings. keep it',
    corrections: 1,
  });

  const cleaned = await cleanTranscriptText('Um, deploy to staging wait no production', {
    llmCleanup: async value => `${value}.`,
  });
  assert.equal(cleaned.text, 'Deploy to production.');
  assert.equal(cleaned.corrections, 1);
  assert.equal(cleaned.llmCleaned, true);
});

test('rankMicrophones prioritizes USB/built-in mics above Bluetooth earbuds and honors user order', () => {
  const devices = [
    {deviceId: 'airpods', label: 'Alex’s AirPods Pro (Bluetooth)'},
    {deviceId: 'builtin', label: 'MacBook Pro Microphone'},
    {deviceId: 'usb', label: 'Shure MV7 USB Microphone'},
    {deviceId: 'virtual', label: 'BlackHole 2ch'},
  ];
  const ranked = rankMicrophones(devices);
  assert.deepEqual(ranked.map(d => d.deviceId), ['usb', 'builtin', 'virtual', 'airpods']);
  assert.equal(ranked.at(-1)!.isBluetooth, true);

  const custom = rankMicrophones(devices, ['builtin', 'airpods']);
  assert.deepEqual(custom.slice(0, 2).map(d => d.deviceId), ['builtin', 'airpods']);
});

test('Mac voice discovery shares in-flight work and keeps only successful results', {skip: process.platform !== 'darwin'}, async t => {
  const cacheHome = await mkdtemp(path.join(os.tmpdir(), 'aux-speech-voices-'));
  try {
    const sample = fakeDaemon(cacheHome);
    let probes = 0;
    const daemon: Daemon = {...sample, launcher(file, args, options) {
      assert.equal(file, '/usr/bin/say');
      assert.deepEqual(args, ['-v', '?']);
      probes++;
      const failed = probes === 1 || probes === 3;
      if (!failed) options.onStdout(Buffer.from(probes === 2 ? 'Zoe en_US # Hi' : 'Daniel en_GB # Hello'));
      return {done: Promise.resolve({exitCode: failed ? null : 0, signal: failed ? 'SIGTERM' : null}), kill() {}};
    }};
    const names = async () => (await listLocalTtsEngines(daemon)).voices.map(v => v.id);
    assert.deepEqual(await Promise.all([names(), names()]), [[], []]);
    assert.equal(probes, 1);
    assert.deepEqual(await names(), ['Zoe']);
    assert.deepEqual(await names(), ['Zoe']);
    assert.equal(probes, 2);
    const later = Date.now() + 61_000;
    t.mock.method(Date, 'now', () => later);
    assert.deepEqual(await names(), ['Zoe'], 'failed refresh keeps the last good list');
    assert.deepEqual(await names(), ['Daniel'], 'next request can recover immediately');
    assert.equal(probes, 4);
  } finally {
    await rm(cacheHome, {recursive: true, force: true});
  }
});

test('parseMacOsVoices and real local macOS say synthesis produce valid WAV + word spans', async () => {
  const parsed = parseMacOsVoices('Samantha (Enhanced) en_US    # Hello!\nZoe (Premium)       en_US    # Hi\nDaniel              en_GB    # Cheer');
  assert.deepEqual(parsed.map(v => [v.id, v.locale, v.quality]), [
    ['Samantha (Enhanced)', 'en-US', 'enhanced'],
    ['Zoe (Premium)', 'en-US', 'neural'],
    ['Daniel', 'en-GB', 'standard'],
  ]);

  if (process.platform !== 'darwin') return;
  const cacheHome = await mkdtemp(path.join(os.tmpdir(), 'aux-speech-test-'));
  try {
    const daemon = fakeDaemon(cacheHome);
    const info = await listLocalTtsEngines(daemon);
    assert.ok(info.engines.includes('macos-say'));
    assert.ok(info.voices.length > 0);
    const result = await synthesizeSpeech(daemon, {
      text: 'Aux read aloud test.\n\n```js\nconsole.log("skipped");\n```\n\nValue is $x^2$.',
      engine: 'macos-say',
      rate: 1.2,
    });
    assert.equal(result.engine, 'macos-say');
    assert.equal(result.mimeType, 'audio/wav');
    assert.equal(result.skippedCodeBlocks, 1);
    assert.ok(result.durationMs > 200);
    assert.ok(result.audioBase64.length > 500);
    assert.ok(result.words.length >= 6);
    assert.ok(result.spokenText.includes('x squared'));

    // Auto fallback clears Kokoro/Piper voice IDs before falling back to macOS say.
    assert.equal(macOsVoiceOrDefault('af_heart'), undefined);
    assert.equal(macOsVoiceOrDefault('piper:en_US-lessac'), undefined);
    assert.equal(macOsVoiceOrDefault('Samantha'), 'Samantha');
    assert.deepEqual(discoverPiperModels([cacheHome]), []);
    assert.ok(!info.voices.some(v => v.id === 'piper-default'));
    const fallbackRes = await synthesizeSpeech(daemon, {
      text: 'Fallback voice check.',
      engine: 'auto',
      voice: 'af_heart',
    });
    assert.equal(fallbackRes.engine, 'macos-say');
    assert.ok(fallbackRes.audioBase64.length > 200);
  } finally {
    await rm(cacheHome, {recursive: true, force: true});
  }
});

test('speech catalog metadata, Kokoro 54 voices, and Parakeet 25 languages are pinned cleanly', () => {
  assert.match(SHERPA_RUNTIME_SPEC.sha256, /^[a-f0-9]{64}$/);
  assert.ok(SHERPA_RUNTIME_SPEC.url.startsWith('https://github.com/k2-fsa/sherpa-onnx/releases/download/'));
  assert.equal(TTS_MODELS.length, 1);
  assert.equal(TTS_MODELS[0]!.id, 'kokoro-v1-int8');
  assert.deepEqual(STT_MODELS.map(m => m.id), ['parakeet-tdt-0.6b-v3', 'whisper-large-v3-turbo', 'whisper-base']);
  for (const model of ALL_SPEECH_MODELS) {
    assert.match(model.sha256, /^[a-f0-9]{64}$/);
    assert.ok(model.sizeBytes > 10_000_000);
    assert.ok(model.requiredFiles.length >= 2);
  }
  assert.equal(KOKORO_VOICES.length, 54);
  assert.deepEqual([...KOKORO_VOICES.map(v => v.sid)].sort((a, b) => a - b), Array.from({length: 54}, (_, i) => i));
  assert.equal(new Set(KOKORO_VOICES.map(v => v.id)).size, 54);
  assert.equal(PARAKEET_V3_LANGUAGES.size, 25);
  assert.ok(PARAKEET_V3_LANGUAGES.has('en') && PARAKEET_V3_LANGUAGES.has('de') && !PARAKEET_V3_LANGUAGES.has('ja'));
});

test('buildKokoroOovLexiconFile supplies curated tech/brand IPA and deterministic G2P for OOV words', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aux-lexicon-test-'));
  try {
    const baseLexicon = path.join(dir, 'lexicon-us-english.txt');
    await writeFile(baseLexicon, 'hello h ə l ˈO\nworld w ˈɜ l d\n', 'utf8');
    const expanded = expandTextForKokoro('Hello Aux OAuth tRPC camelCaseTest zylophonic world');
    assert.ok(expanded.includes('camel Case Test'));
    const outFile = await buildKokoroOovLexiconFile(expanded, [baseLexicon], dir);
    assert.ok(outFile);
    const out = await readFile(outFile, 'utf8');
    assert.ok(out.includes('aux ˈ ɔ k s'));
    assert.ok(out.includes('oauth '));
    assert.ok(out.includes('trpc '));
    assert.ok(out.includes('zylophonic '));
    assert.ok(!out.includes('\nhello ') && !out.startsWith('hello '));
    assert.ok(!out.includes('\nworld ') && !out.startsWith('world '));
    assert.ok(englishWordToKokoroPhones('zephyr').length > 0);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('speech config persistence tracks selectionRevision and URL/error helpers format hosts cleanly', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aux-speech-cfg-'));
  try {
    const daemon = fakeDaemon(dir);
    assert.deepEqual(readSpeechConfig(daemon, 0), DEFAULT_SPEECH_CONFIG);

    const saved = writeSpeechConfig(daemon, {
      ...DEFAULT_SPEECH_CONFIG,
      tts: {...DEFAULT_SPEECH_CONFIG.tts, mode: 'local', modelId: 'kokoro-v1-int8', voice: 'af_bella', rate: 1.5},
    }, 0);
    assert.equal(saved.tts.voice, 'af_bella');
    assert.equal(saved.tts.rate, 1.5);

    const afterRate = patchSpeechConfig(daemon, {tts: {rate: 1.25}}, 0);
    assert.equal(afterRate.tts.selectionRevision, 0);

    const afterMode = patchSpeechConfig(daemon, {tts: {mode: 'custom'}}, 0);
    assert.equal(afterMode.tts.selectionRevision, 1);

    assert.equal(resolveOpenAiAudioUrl('https://api.openai.com/v1', '/audio/speech'), 'https://api.openai.com/v1/audio/speech');
    assert.equal(resolveOpenAiAudioUrl('http://127.0.0.1:8880/v1/', '/audio/speech'), 'http://127.0.0.1:8880/v1/audio/speech');
    assert.equal(resolveOpenAiAudioUrl('http://localhost:8000/v1/audio/transcriptions', '/audio/transcriptions'), 'http://localhost:8000/v1/audio/transcriptions');
    assert.throws(() => resolveOpenAiAudioUrl('file:///etc/passwd', '/audio/speech'));
    assert.throws(() => resolveOpenAiAudioUrl('', '/audio/speech'));

    assert.equal(formatEndpointHttpError(401, 'https://api.example.com/v1/audio/speech'), '401 from api.example.com: the key was refused.');
    assert.equal(formatEndpointHttpError(404, 'http://127.0.0.1:8080/v1/audio/speech'), '404 from 127.0.0.1:8080: endpoint or model was not found.');
    assert.equal(formatEndpointHttpError(429, 'https://api.example.com/v1/audio/transcriptions'), '429 from api.example.com: rate limit reached.');
    assert.equal(SPEECH_TTS_CREDENTIAL_ID, 'service:speech-tts');
    assert.equal(SPEECH_STT_CREDENTIAL_ID, 'service:speech-stt');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('speechRoot isolates downloaded models outside Control/Tasks and Caches', () => {
  const prodDaemon = fakeDaemon('/tmp/cache', {agentCliHome: '/Users/alice/Library/Application Support/dev.aux.agent-cli'});
  assert.equal(speechRoot(prodDaemon), '/Users/alice/Library/Application Support/dev.aux.speech');

  const testDaemon = fakeDaemon('/tmp/aux-home/cache', {agentCliHome: '/tmp/aux-home/agent-cli'});
  assert.equal(speechRoot(testDaemon), '/tmp/aux-home/speech-models');
});

test('model manager supports HTTP Range resume, SHA-256 verification, checksum rejection, low-space check, update detection, cancel, and delete', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aux-speech-dl-'));
  const archiveSrc = path.join(dir, 'src-pkg');
  const modelDirName = 'kokoro-int8-multi-lang-v1_0';
  const archivePath = path.join(dir, `${modelDirName}.tar.bz2`);
  await mkdir(path.join(archiveSrc, modelDirName), {recursive: true});
  await writeFile(path.join(archiveSrc, modelDirName, 'model.int8.onnx'), Buffer.alloc(64 * 1024, 0x42));
  await writeFile(path.join(archiveSrc, modelDirName, 'voices.bin'), Buffer.alloc(16 * 1024, 0x24));
  await writeFile(path.join(archiveSrc, modelDirName, 'tokens.txt'), 'a 1\n', 'utf8');
  await writeFile(path.join(archiveSrc, modelDirName, 'lexicon-us-en.txt'), 'hello h ə l ˈ O\n', 'utf8');
  await writeFile(path.join(archiveSrc, modelDirName, 'lexicon-gb-en.txt'), 'hello h ə l ˈ O\n', 'utf8');
  execFileSync('/usr/bin/tar', ['-cjf', archivePath, '-C', archiveSrc, modelDirName]);
  const archiveBytes = readFileSync(archivePath);
  const archiveSha256 = createHash('sha256').update(archiveBytes).digest('hex');

  let requestCount = 0;
  let cutFirstHalf = true;
  let seenRangeHeader = '';
  let serveCorrupt = false;
  let stallRequest = false;
  const server = http.createServer((req, res) => {
    requestCount += 1;
    if (stallRequest) {
      res.writeHead(200, {'content-type': 'application/octet-stream', 'content-length': String(archiveBytes.length)});
      res.write(archiveBytes.subarray(0, 1024));
      return;
    }
    const payload = serveCorrupt ? Buffer.concat([Buffer.from('BAD!'), archiveBytes.subarray(4)]) : archiveBytes;
    const range = req.headers.range;
    if (range) {
      seenRangeHeader = String(range);
      const match = /^bytes=(\d+)-$/.exec(seenRangeHeader);
      const start = match ? Number(match[1]) : 0;
      const slice = payload.subarray(start);
      res.writeHead(206, {
        'content-type': 'application/octet-stream',
        'content-length': String(slice.length),
        'content-range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
      });
      res.end(slice);
      return;
    }
    if (cutFirstHalf) {
      cutFirstHalf = false;
      const half = Math.floor(payload.length / 2);
      res.writeHead(200, {'content-type': 'application/octet-stream', 'content-length': String(payload.length)});
      res.write(payload.subarray(0, half), () => setTimeout(() => res.socket?.destroy(), 30));
      return;
    }
    res.writeHead(200, {'content-type': 'application/octet-stream', 'content-length': String(payload.length)});
    res.end(payload);
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}/model.tar.bz2`;

  try {
    const daemon = fakeDaemon(path.join(dir, 'home', 'cache'), {agentCliHome: path.join(dir, 'home', 'agent-cli')});
    const spec: SpeechModelSpec = {
      ...TTS_MODELS[0]!,
      url: baseUrl,
      sizeBytes: archiveBytes.length,
      extractedBytes: 128 * 1024,
      sha256: archiveSha256,
      requiredFiles: ['model.int8.onnx', 'voices.bin', 'tokens.txt'],
    };

    // 1. Pre-flight low disk space check.
    const noSpace = startSpeechModelDownload(daemon, spec.id, {
      specOverride: spec,
      skipRuntime: true,
      freeBytesProvider: async () => 1024,
    });
    await noSpace.done;
    const viewNoSpace = buildSpeechCatalogView(daemon);
    assert.equal(viewNoSpace.tts[0]!.download?.phase, 'error');
    assert.equal(viewNoSpace.tts[0]!.download?.errorCode, 'no-space');

    // 2. First attempt drops halfway -> leaves `.partial` file; second attempt resumes with Range header and passes SHA-256!
    const first = startSpeechModelDownload(daemon, spec.id, {specOverride: spec, skipRuntime: true});
    await first.done;
    const afterDrop = buildSpeechCatalogView(daemon);
    assert.equal(afterDrop.tts[0]!.download?.phase, 'error');
    assert.equal(afterDrop.tts[0]!.download?.errorCode, 'network');

    let completedCallback = false;
    const resumed = startSpeechModelDownload(daemon, spec.id, {
      specOverride: spec,
      skipRuntime: true,
      onComplete: () => { completedCallback = true; },
    });
    await resumed.done;
    assert.equal(completedCallback, true);
    assert.ok(seenRangeHeader.startsWith('bytes='), `expected Range resume header, got "${seenRangeHeader}"`);
    assert.equal(requestCount, 2);

    const installed = installedModelPaths(daemon, spec.id);
    assert.ok(installed);
    assert.equal(installed.updateAvailable, true); // Installed test sha256 differs from catalog pinned sha256 -> flags updateAvailable!
    assert.ok(getSpeechDiskUsage(daemon, spec.id) > 60 * 1024);
    assert.ok(existsSync(path.join(modelDirOf(daemon, spec), 'model.int8.onnx')));

    // 3. Immediate deletion removes installed dir cleanly.
    assert.equal(await deleteSpeechModel(daemon, spec.id), true);
    assert.equal(installedModelPaths(daemon, spec.id), undefined);

    // 4. Corrupt SHA-256 fails with errorCode='checksum' and cleans up the corrupt part file.
    serveCorrupt = true;
    const bad = startSpeechModelDownload(daemon, spec.id, {specOverride: spec, skipRuntime: true});
    await bad.done;
    const afterBad = buildSpeechCatalogView(daemon);
    assert.equal(afterBad.tts[0]!.download?.phase, 'error');
    assert.equal(afterBad.tts[0]!.download?.errorCode, 'checksum');
    assert.equal(existsSync(path.join(speechRoot(daemon), '.partial', `${spec.id}.tar.bz2.part`)), false);
    serveCorrupt = false;

    // 5. Cancellation aborts in-flight download cleanly.
    stallRequest = true;
    const stalled = startSpeechModelDownload(daemon, spec.id, {specOverride: spec, skipRuntime: true});
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(cancelSpeechModelDownload(daemon, spec.id), true);
    await stalled.done;
    assert.equal(buildSpeechCatalogView(daemon).tts[0]!.download, undefined);
  } finally {
    server.close();
    await rm(dir, {recursive: true, force: true});
  }
});

test('custom OpenAI-compatible TTS and STT endpoints route audio, enforce auth errors, and work keyless', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aux-speech-custom-'));
  const samplePcm = new Int16Array(16_000);
  for (let i = 3200; i < 12_800; i++) {
    samplePcm[i] = Math.round(Math.sin((i / 16_000) * 2 * Math.PI * 330) * 10_000);
  }
  const sampleWav = encodeWavPcm(samplePcm, 16_000);

  let lastTtsAuth: string | undefined;
  let lastTtsBody: Record<string, unknown> | undefined;
  let lastSttAuth: string | undefined;
  let lastSttRaw = '';
  let requireAuth = true;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
      const auth = req.headers.authorization;
      if (requireAuth && auth !== 'Bearer test-secret-123') {
        res.writeHead(401, {'content-type': 'application/json'});
        res.end(JSON.stringify({error: {message: 'Invalid API key'}}));
        return;
      }
      if (req.url === '/v1/audio/speech') {
        lastTtsAuth = auth;
        lastTtsBody = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
        res.writeHead(200, {'content-type': 'audio/wav'});
        res.end(sampleWav);
        return;
      }
      if (req.url === '/v1/audio/transcriptions') {
        lastSttAuth = auth;
        lastSttRaw = buf.toString('utf8');
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify({text: 'Um, hello from custom endpoint'}));
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;

  try {
    const daemon = fakeDaemon(dir);
    patchSpeechConfig(daemon, {
      tts: {mode: 'custom', custom: {baseUrl, model: 'my-tts', voice: 'nova', responseFormat: 'wav'}},
      stt: {mode: 'custom', custom: {baseUrl, model: 'whisper-large', language: 'en'}},
    }, 0);

    // Invalid key returns host-named 401 message.
    const badTtsTest = await testCustomTtsEndpoint({baseUrl, apiKey: 'wrong', model: 'my-tts', voice: 'nova', responseFormat: 'wav'});
    assert.equal(badTtsTest.ok, false);
    assert.match(badTtsTest.error ?? '', /^401 from 127\.0\.0\.1:\d+: the key was refused\.$/);

    const badSttTest = await testCustomSttEndpoint({baseUrl, apiKey: 'wrong', model: 'whisper-large', language: 'en'});
    assert.equal(badSttTest.ok, false);
    assert.match(badSttTest.error ?? '', /^401 from 127\.0\.0\.1:\d+: the key was refused\.$/);

    // Valid key passes test endpoints.
    const okTtsTest = await testCustomTtsEndpoint({baseUrl, apiKey: 'test-secret-123', model: 'my-tts', voice: 'nova', responseFormat: 'wav'});
    assert.equal(okTtsTest.ok, true);
    assert.equal(lastTtsAuth, 'Bearer test-secret-123');
    assert.equal(lastTtsBody?.model, 'my-tts');

    const okSttTest = await testCustomSttEndpoint({baseUrl, apiKey: 'test-secret-123', model: 'whisper-large', language: 'en'});
    assert.equal(okSttTest.ok, true);
    assert.equal(lastSttAuth, 'Bearer test-secret-123');

    // Keyless local server works cleanly (no Authorization header sent).
    requireAuth = false;
    lastTtsAuth = 'should-clear';
    lastSttAuth = 'should-clear';
    const synth = await synthesizeSpeech(daemon, {text: 'Testing keyless custom TTS.'});
    assert.equal(synth.engine, 'custom');
    assert.equal(synth.mimeType, 'audio/wav');
    assert.equal(lastTtsAuth, undefined);
    assert.ok(synth.audioBase64.length > 500);

    const stt = await transcribeAudio(daemon, {
      audioBase64: sampleWav.toString('base64'),
      vocabulary: ['Aux', 'Parakeet'],
    });
    assert.equal(stt.engine, 'custom');
    assert.equal(lastSttAuth, undefined);
    assert.equal(stt.text, 'Hello from custom endpoint');
    assert.ok(lastSttRaw.includes('whisper-large'));
    assert.ok(lastSttRaw.includes('Aux, Parakeet'));

    // Ensure custom STT failure throws rather than silently falling back.
    requireAuth = true;
    await assert.rejects(
      () => transcribeAudio(daemon, {audioBase64: sampleWav.toString('base64')}),
      /401 from 127\.0\.0\.1:\d+: the key was refused\./,
    );

    // Ensure speech.json never holds any key material.
    const rawCfg = await readFile(path.join(dir, 'speech-0.json'), 'utf8');
    assert.ok(!rawCfg.includes('test-secret-123'));
  } finally {
    server.close();
    await rm(dir, {recursive: true, force: true});
  }
});

test('parseSherpaOfflineJson extracts transcript text and token timestamps from sherpa-onnx-offline output', () => {
  const sampleOut = [
    'Creating recognizer ...',
    'Done!',
    '/tmp/test.wav',
    '{"lang": "", "emotion": "", "event": "", "text": " Hello Aux, voice models work. ", "timestamps": [0.12, 0.45], "tokens": [" Hello", " Aux"]}',
    '----',
  ].join('\n');
  assert.deepEqual(parseSherpaOfflineJson(sampleOut), {
    text: 'Hello Aux, voice models work.',
    tokens: [' Hello', ' Aux'],
    timestamps: [0.12, 0.45],
  });
});

test('transcribeAudio respects saved.stt.mode === system even when a local sherpa STT model is installed', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aux-speech-stt-sys-'));
  const prevSpeechHome = process.env.AUX_SPEECH_HOME;
  process.env.AUX_SPEECH_HOME = path.join(dir, 'speech-home');
  const daemon = {
    config: {cacheHome: dir, controlHome: dir, agentCliHome: path.join(dir, 'agent-cli')},
    data: {accounts: {allAccountIds: () => [0], getCurrentAccountId: () => 0}},
  } as unknown as Daemon;

  try {
    // Seed a fake installed runtime + parakeet model on disk so findInstalledLocalSttModel() succeeds.
    const rtDir = path.join(process.env.AUX_SPEECH_HOME, 'runtime', SHERPA_RUNTIME_SPEC.dirName);
    await mkdir(path.join(rtDir, 'bin'), {recursive: true});
    await mkdir(path.join(rtDir, 'lib'), {recursive: true});
    await writeFile(path.join(rtDir, '.aux-installed.json'), JSON.stringify({id: SHERPA_RUNTIME_SPEC.id, sha256: SHERPA_RUNTIME_SPEC.sha256}));
    await writeFile(path.join(rtDir, 'bin', 'sherpa-onnx-offline-tts'), '');
    await writeFile(path.join(rtDir, 'bin', 'sherpa-onnx-offline'), '');
    await writeFile(path.join(rtDir, 'lib', 'libonnxruntime.dylib'), '');

    const parakeet = findSpeechModel('parakeet-tdt-0.6b-v3')!;
    const modelDir = path.join(process.env.AUX_SPEECH_HOME, 'models', parakeet.id);
    await mkdir(modelDir, {recursive: true});
    await writeFile(path.join(modelDir, '.aux-installed.json'), JSON.stringify({id: parakeet.id, sha256: parakeet.sha256}));
    for (const rel of parakeet.requiredFiles) {
      await writeFile(path.join(modelDir, rel), 'stub');
    }

    patchSpeechConfig(daemon, {stt: {mode: 'system', modelId: parakeet.id}}, 0);
    const wav = encodeWavPcm(new Int16Array(16_000).fill(5000), 16_000);
    const res = await transcribeAudio(daemon, {accountId: 0, audioBase64: wav.toString('base64'), engine: 'auto'});
    assert.equal(res.engine, 'unavailable');
    assert.equal(res.fallbackToNative, true);
  } finally {
    if (prevSpeechHome === undefined) delete process.env.AUX_SPEECH_HOME;
    else process.env.AUX_SPEECH_HOME = prevSpeechHome;
    await rm(dir, {recursive: true, force: true});
  }
});

test('readSpeechConfig caches per daemon/account, clones outputs, and invalidates on writes and external edits', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aux-speech-cache-'));
  try {
    const daemonA = fakeDaemon(dir);
    const daemonB = fakeDaemon(dir);

    const first = readSpeechConfig(daemonA, 0);
    assert.equal(first.stt.language, '');
    // Mutating returned config must never corrupt the in-memory cache.
    first.stt.language = 'mutated';
    assert.equal(readSpeechConfig(daemonA, 0).stt.language, '');

    patchSpeechConfig(daemonA, {stt: {language: 'en-US'}}, 0);
    assert.equal(readSpeechConfig(daemonA, 0).stt.language, 'en-US');
    assert.equal(readSpeechConfig(daemonB, 0).stt.language, 'en-US');

    // External direct write to speech-0.json invalidates cached mtime/size/inode immediately.
    const externalCfg = {...DEFAULT_SPEECH_CONFIG, stt: {...DEFAULT_SPEECH_CONFIG.stt, language: 'de-DE', stripFillers: false}};
    await writeFile(path.join(dir, 'speech-0.json'), `${JSON.stringify(externalCfg, null, 2)}\n`, 'utf8');
    const reloaded = readSpeechConfig(daemonA, 0);
    assert.equal(reloaded.stt.language, 'de-DE');
    assert.equal(reloaded.stt.stripFillers, false);

    // Deleting the file externally falls back cleanly to defaults.
    await rm(path.join(dir, 'speech-0.json'));
    assert.equal(readSpeechConfig(daemonA, 0).stt.language, '');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('filterSttHallucinations strips noise markers and suppresses near-silent hallucinations while keeping voiced speech', () => {
  // Always strip non-speech noise markers.
  assert.equal(filterSttHallucinations('[BLANK_AUDIO]'), '');
  assert.equal(filterSttHallucinations('  [inaudible]  (music)  ♪ soft music ♪ '), '');
  assert.equal(filterSttHallucinations('[Music] Open Calendar (applause)'), 'Open Calendar');
  assert.equal(filterSttHallucinations('♪ Open Calendar'), 'Open Calendar');
  assert.equal(filterSttHallucinations('Open (settings)'), 'Open (settings)');

  // Suppress phantom hallucinations when speechRatio < 0.08 or !hadSpeech.
  const quiet = {speechRatio: 0.04, hadSpeech: true};
  const silent = {speechRatio: 0, hadSpeech: false};
  assert.equal(filterSttHallucinations('you', quiet), '');
  assert.equal(filterSttHallucinations('Thank you.', quiet), '');
  assert.equal(filterSttHallucinations('Thanks for watching!', quiet), '');
  assert.equal(filterSttHallucinations('Thank you', silent), '');
  assert.equal(filterSttHallucinations('Open Safari', quiet), 'Open Safari');

  // Keep real spoken phrases when clearly voiced (speechRatio >= 0.08).
  const voiced = {speechRatio: 0.25, hadSpeech: true};
  assert.equal(filterSttHallucinations('Thank you', voiced), 'Thank you');
  assert.equal(filterSttHallucinations('You', voiced), 'You');
  assert.equal(cleanTranscriptTextSync('Um, [BLANK_AUDIO] thank you', {vad: voiced}).text, 'Thank you');
});

test('transcribeAudio accepts raw pcm16 directly and filters near-silent hallucinations from endpoints', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aux-speech-pcm16-'));
  let nextReply = 'Thank you.';
  let requestCount = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      requestCount++;
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({text: nextReply}));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;

  try {
    const daemon = fakeDaemon(dir);
    patchSpeechConfig(daemon, {stt: {mode: 'custom', custom: {baseUrl, model: 'whisper-1', language: 'en'}}}, 0);

    // Build a 3s clip with a tiny 140ms voiced blip (speechRatio ~ 0.047 < 0.08) -> triggers hallucination filter.
    const nearSilent = new Int16Array(16_000 * 3);
    for (let i = 16_000; i < 16_000 + 2_240; i++) {
      nearSilent[i] = Math.round(Math.sin((i / 16_000) * 2 * Math.PI * 300) * 10_000);
    }
    const filtered = await transcribeAudio(daemon, {accountId: 0, pcm16: nearSilent, sampleRate: 16_000});
    assert.equal(filtered.engine, 'custom');
    assert.ok(filtered.vad && filtered.vad.hadSpeech && filtered.vad.speechRatio < 0.08);
    assert.equal(filtered.text, '');
    assert.equal(requestCount, 1);

    // Clearly voiced 1s clip (speechRatio >= 0.5) keeps real spoken "Thank you.".
    const voiced = new Int16Array(16_000);
    for (let i = 2_000; i < 14_000; i++) {
      voiced[i] = Math.round(Math.sin((i / 16_000) * 2 * Math.PI * 300) * 10_000);
    }
    nextReply = 'Thank you.';
    const kept = await transcribeAudio(daemon, {accountId: 0, pcm16: voiced, sampleRate: 16_000});
    assert.ok(kept.vad && kept.vad.speechRatio >= 0.08);
    assert.equal(kept.text, 'Thank you.');
    assert.equal(requestCount, 2);

    // Pure silence skips network altogether.
    const silence = new Int16Array(16_000);
    const quietRes = await transcribeAudio(daemon, {accountId: 0, pcm16: silence, sampleRate: 16_000});
    assert.equal(quietRes.text, '');
    assert.equal(requestCount, 2);
  } finally {
    server.close();
    await rm(dir, {recursive: true, force: true});
  }
});

test('warm loopback whisper-server strictly rejects non-loopback hosts, refuses redirects, caches health, and transcribes in local-cli mode', async () => {
  // Strict loopback validation rejects 0.0.0.0, LAN, remote domains, credentials, and non-HTTP schemes.
  assert.equal(assertLoopbackUrl('http://127.0.0.1:8178/'), 'http://127.0.0.1:8178');
  assert.equal(assertLoopbackUrl('http://localhost:8178'), 'http://localhost:8178');
  assert.equal(assertLoopbackUrl('http://[::1]:8178'), 'http://[::1]:8178');
  for (const bad of [
    'http://0.0.0.0:8178',
    'http://192.168.1.50:8178',
    'http://10.0.0.1:8178',
    'http://example.com:8178',
    'http://127.0.0.1.evil.com:8178',
    'http://localhost.evil.com:8178',
    'http://user:pass@127.0.0.1:8178',
    'file:///etc/passwd',
    '',
  ]) {
    assert.throws(() => assertLoopbackUrl(bad), `must reject ${bad}`);
    await assert.rejects(() => probeWhisperServer(bad), `probe must reject ${bad}`);
    await assert.rejects(() => transcribeWithWhisperServer(Buffer.from('RIFF'), {baseUrl: bad}), `transcribe must reject ${bad}`);
  }

  let healthHits = 0;
  let inferenceBody = '';
  let serveRedirect = false;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      if (serveRedirect) {
        res.writeHead(302, {location: 'https://example.com/steal'});
        res.end();
        return;
      }
      if (req.url === '/health') {
        healthHits++;
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify({status: 'ok'}));
        return;
      }
      if (req.url === '/inference') {
        inferenceBody = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify({text: 'Um, open Terminal'}));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}`;

  const dir = await mkdtemp(path.join(os.tmpdir(), 'aux-speech-whisper-srv-'));
  const prevEnv = process.env.AUX_WHISPER_SERVER_URL;
  process.env.AUX_WHISPER_SERVER_URL = url;
  clearWhisperHealthCache();

  try {
    const stops: (() => void | Promise<void>)[] = [];
    const daemon: Daemon = {
      ...fakeDaemon(dir),
      onStop(_label, fn) { stops.push(fn); },
    };
    patchSpeechConfig(daemon, {stt: {mode: 'local-cli', language: 'en'}}, 0);

    // Prewarm caches /health probe; second probe uses cache without hitting network.
    await prewarmStt(daemon, undefined, 0);
    assert.equal(isWhisperServerRecentlyHealthy(url), true);
    assert.equal(await probeWhisperServer(url), true);
    assert.equal(healthHits, 1);

    // Transcribe routes through loopback whisper-server with response_format=json and temperature=0.
    const pcm = new Int16Array(16_000);
    for (let i = 2_000; i < 14_000; i++) {
      pcm[i] = Math.round(Math.sin((i / 16_000) * 2 * Math.PI * 300) * 10_000);
    }
    const res = await transcribeAudio(daemon, {accountId: 0, pcm16: pcm, sampleRate: 16_000});
    assert.equal(res.engine, 'whisper-server');
    assert.equal(res.text, 'Open Terminal');
    assert.match(inferenceBody, /name="response_format"\r\n\r\njson/);
    assert.match(inferenceBody, /name="temperature"\r\n\r\n0/);
    assert.match(inferenceBody, /name="language"\r\n\r\nen/);
    assert.equal(healthHits, 1);

    // Redirect responses are strictly refused (`redirect: 'error'`).
    serveRedirect = true;
    clearWhisperHealthCache(url);
    assert.equal(await probeWhisperServer(url, {force: true}), false);
    await assert.rejects(() => transcribeWithWhisperServer(encodeWavPcm(pcm, 16_000), {baseUrl: url}));

    await disposeWarmStt(daemon);
  } finally {
    clearWhisperHealthCache();
    if (prevEnv === undefined) delete process.env.AUX_WHISPER_SERVER_URL;
    else process.env.AUX_WHISPER_SERVER_URL = prevEnv;
    server.close();
    await rm(dir, {recursive: true, force: true});
  }
});

test('findSafePython3 rejects /usr/bin/python3 shim and symlinks to it, and disposeWarmStt awaits reaping and blocks post-shutdown spawns', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aux-speech-dispose-'));
  const prevPython = process.env.AUX_PYTHON3;
  const prevSpeechHome = process.env.AUX_SPEECH_HOME;
  try {
    // 1. Non-shim python detection refuses /usr/bin/python3 directly and via symlink.
    if (existsSync('/usr/bin/python3')) {
      process.env.AUX_PYTHON3 = '/usr/bin/python3';
      assert.equal(findSafePython3(), undefined);
      const link = path.join(dir, 'py-shim');
      await symlink('/usr/bin/python3', link);
      process.env.AUX_PYTHON3 = link;
      assert.equal(findSafePython3(), undefined);
    }

    // 2. disposeWarmStt awaits launched.done reaping and prevents any subsequent warm spawn.
    if (process.platform === 'darwin' && process.arch === 'arm64') {
      const fakePy = path.join(dir, 'fake-python3');
      await writeFile(fakePy, '#!/bin/sh\nexit 0\n', {mode: 0o755});
      process.env.AUX_PYTHON3 = fakePy;
      process.env.AUX_SPEECH_HOME = path.join(dir, 'speech-home');

      const rtDir = path.join(process.env.AUX_SPEECH_HOME, 'runtime', SHERPA_RUNTIME_SPEC.dirName);
      await mkdir(path.join(rtDir, 'bin'), {recursive: true});
      await mkdir(path.join(rtDir, 'lib'), {recursive: true});
      await writeFile(path.join(rtDir, '.aux-installed.json'), JSON.stringify({id: SHERPA_RUNTIME_SPEC.id, version: SHERPA_RUNTIME_SPEC.version, sha256: SHERPA_RUNTIME_SPEC.sha256}));
      await writeFile(path.join(rtDir, 'bin', 'sherpa-onnx-offline-tts'), '');
      await writeFile(path.join(rtDir, 'bin', 'sherpa-onnx-offline'), '');
      await writeFile(path.join(rtDir, 'lib', 'libonnxruntime.dylib'), '');
      await writeFile(path.join(rtDir, 'lib', 'libsherpa-onnx-c-api.dylib'), '');

      const parakeet = findSpeechModel('parakeet-tdt-0.6b-v3')!;
      const modelDir = path.join(process.env.AUX_SPEECH_HOME, 'models', parakeet.id);
      await mkdir(modelDir, {recursive: true});
      await writeFile(path.join(modelDir, '.aux-installed.json'), JSON.stringify({id: parakeet.id, sha256: parakeet.sha256}));
      for (const rel of parakeet.requiredFiles) await writeFile(path.join(modelDir, rel), 'stub');

      let spawnCount = 0;
      let reaped = false;
      const doneDeferred = Promise.withResolvers<{exitCode: number | null; signal: string | null}>();
      const {PassThrough} = await import('node:stream');
      const daemon: Daemon = {
        ...fakeDaemon(dir, {agentCliHome: path.join(dir, 'agent-cli')}),
        launcher(_file, _args, options) {
          spawnCount++;
          const stdin = new PassThrough();
          queueMicrotask(() => options.onStdout(Buffer.from('{"ready":true}\n')));
          return {
            stdin,
            done: doneDeferred.promise,
            kill(signal) {
              if (signal === 'SIGTERM' && !reaped) {
                setTimeout(() => {
                  reaped = true;
                  doneDeferred.resolve({exitCode: 0, signal: 'SIGTERM'});
                }, 25);
              }
            },
          };
        },
      };

      const installed = installedModelPaths(daemon, parakeet.id)!;
      const startPromise = transcribePcmWithWarmSherpa(daemon, new Int16Array(1600), 16_000, installed, {threads: 2});
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(spawnCount, 1);

      // disposeWarmStt must not resolve until the child actually finishes exiting.
      assert.equal(reaped, false);
      await disposeWarmStt(daemon);
      assert.equal(reaped, true);
      assert.equal(await startPromise, undefined);

      // Post-dispose spawn attempts must be refused cleanly.
      assert.equal(await transcribePcmWithWarmSherpa(daemon, new Int16Array(1600), 16_000, installed, {threads: 2}), undefined);
      assert.equal(spawnCount, 1);
    }
  } finally {
    if (prevPython === undefined) delete process.env.AUX_PYTHON3;
    else process.env.AUX_PYTHON3 = prevPython;
    if (prevSpeechHome === undefined) delete process.env.AUX_SPEECH_HOME;
    else process.env.AUX_SPEECH_HOME = prevSpeechHome;
    await rm(dir, {recursive: true, force: true});
  }
});

test('local sherpa fallback writes to reused .tmp/clips path and unlinks clip after transcription', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aux-speech-sherpa-clip-'));
  const prevSpeechHome = process.env.AUX_SPEECH_HOME;
  const prevPython = process.env.AUX_PYTHON3;
  process.env.AUX_SPEECH_HOME = path.join(dir, 'speech-home');
  process.env.AUX_PYTHON3 = 'off';

  let seenWavPath = '';
  const daemon: Daemon = {
    ...fakeDaemon(dir, {agentCliHome: path.join(dir, 'agent-cli')}),
    launcher(_file, args, options) {
      seenWavPath = args.at(-1) ?? '';
      assert.ok(seenWavPath.includes(path.join('.tmp', 'clips', 'clip-')));
      assert.equal(existsSync(seenWavPath), true);
      options.onStdout(Buffer.from('{"text": "Um, open Notes"}\n'));
      return {done: Promise.resolve({exitCode: 0, signal: null}), kill() {}};
    },
  };

  try {
    const rtDir = path.join(process.env.AUX_SPEECH_HOME, 'runtime', SHERPA_RUNTIME_SPEC.dirName);
    await mkdir(path.join(rtDir, 'bin'), {recursive: true});
    await mkdir(path.join(rtDir, 'lib'), {recursive: true});
    await writeFile(path.join(rtDir, '.aux-installed.json'), JSON.stringify({id: SHERPA_RUNTIME_SPEC.id, version: SHERPA_RUNTIME_SPEC.version, sha256: SHERPA_RUNTIME_SPEC.sha256}));
    await writeFile(path.join(rtDir, 'bin', 'sherpa-onnx-offline-tts'), '');
    await writeFile(path.join(rtDir, 'bin', 'sherpa-onnx-offline'), '');
    await writeFile(path.join(rtDir, 'lib', 'libonnxruntime.dylib'), '');

    const parakeet = findSpeechModel('parakeet-tdt-0.6b-v3')!;
    const modelDir = path.join(process.env.AUX_SPEECH_HOME, 'models', parakeet.id);
    await mkdir(modelDir, {recursive: true});
    await writeFile(path.join(modelDir, '.aux-installed.json'), JSON.stringify({id: parakeet.id, sha256: parakeet.sha256}));
    for (const rel of parakeet.requiredFiles) {
      await writeFile(path.join(modelDir, rel), 'stub');
    }

    patchSpeechConfig(daemon, {stt: {mode: 'local', modelId: parakeet.id}}, 0);
    const pcm = new Int16Array(16_000);
    for (let i = 2_000; i < 14_000; i++) {
      pcm[i] = Math.round(Math.sin((i / 16_000) * 2 * Math.PI * 300) * 10_000);
    }
    const res = await transcribeAudio(daemon, {accountId: 0, pcm16: pcm, sampleRate: 16_000});
    assert.equal(res.engine, 'sherpa-parakeet');
    assert.equal(res.text, 'Open Notes');
    assert.ok(seenWavPath);
    assert.equal(existsSync(seenWavPath), false, 'temporary WAV clip must be unlinked after transcription');
  } finally {
    if (prevSpeechHome === undefined) delete process.env.AUX_SPEECH_HOME;
    else process.env.AUX_SPEECH_HOME = prevSpeechHome;
    if (prevPython === undefined) delete process.env.AUX_PYTHON3;
    else process.env.AUX_PYTHON3 = prevPython;
    await rm(dir, {recursive: true, force: true});
  }
});

test('adaptive VAD preserves quiet MacBook/AirPods speech, strips DC bias, rejects steady noise, and normalizes quiet clips', () => {
  const sampleRate = 16_000;

  // Quiet speech (RMS ~0.006, well below legacy 0.012 threshold) over quiet room floor (~0.0005) must be kept.
  const quietSpeech = new Int16Array(sampleRate * 2);
  for (let i = 0; i < quietSpeech.length; i++) {
    const noise = Math.round(((i * 1103515245 + 12345) & 0x1f) - 16);
    const speech = i >= 8000 && i < 20_000 ? Math.round(Math.sin((i / sampleRate) * 2 * Math.PI * 260) * 280) : 0;
    quietSpeech[i] = noise + speech;
  }
  const quietResult = trimSilencePcm(quietSpeech, sampleRate);
  assert.equal(quietResult.hadSpeech, true, 'quiet speech (~0.006 RMS) must not be dropped');
  assert.ok(quietResult.voicedMs >= 600);

  // Crisp single-syllable command (~90 ms voiced) is preserved with minSpeechMs = 80.
  const crisp = new Int16Array(sampleRate);
  for (let i = 4000; i < 4000 + 1600; i++) {
    crisp[i] = Math.round(Math.sin((i / sampleRate) * 2 * Math.PI * 300) * 3500);
  }
  assert.equal(trimSilencePcm(crisp, sampleRate).hadSpeech, true);

  // Steady room/fan noise (~0.005 RMS flat across entire clip) is rejected cleanly.
  const fanNoise = new Int16Array(sampleRate * 2);
  for (let i = 0; i < fanNoise.length; i++) {
    fanNoise[i] = Math.round(Math.sin((i / sampleRate) * 2 * Math.PI * 180) * 230);
  }
  assert.equal(trimSilencePcm(fanNoise, sampleRate).hadSpeech, false);

  // Microphone DC offset (+600) on quiet speech is removed before VAD so silence does not false-trigger.
  const dcClip = new Int16Array(sampleRate * 2);
  for (let i = 0; i < dcClip.length; i++) {
    const jitter = (i % 2 === 0 ? 8 : -8);
    const speech = i >= 12_000 && i < 20_000 ? Math.round(Math.sin((i / sampleRate) * 2 * Math.PI * 240) * 300) : 0;
    dcClip[i] = 600 + jitter + speech;
  }
  const centered = removeDcOffset(dcClip);
  const dcVad = trimSilencePcm(dcClip, sampleRate);
  assert.ok(Math.abs(centered[100]!) < 80, 'DC offset should be centered near zero');
  assert.equal(dcVad.hadSpeech, true);
  assert.ok(dcVad.trimmedStartMs >= 400, 'leading DC-biased silence should still be trimmed');

  // normalizeSpeechPcm boosts quiet speech safely without clipping and leaves already-loud audio untouched.
  const boosted = normalizeSpeechPcm(quietResult.pcm);
  let quietPeak = 0;
  let boostedPeak = 0;
  for (let i = 0; i < quietResult.pcm.length; i++) quietPeak = Math.max(quietPeak, Math.abs(quietResult.pcm[i]!));
  for (let i = 0; i < boosted.length; i++) boostedPeak = Math.max(boostedPeak, Math.abs(boosted[i]!));
  assert.ok(boostedPeak > quietPeak * 3, 'quiet speech should receive gain boost');
  assert.ok(boostedPeak <= 0.86 * 32767, 'normalization must not clip');

  const loud = new Int16Array(1600);
  for (let i = 0; i < loud.length; i++) loud[i] = Math.round(Math.sin((i / sampleRate) * 2 * Math.PI * 300) * 20_000);
  assert.equal(normalizeSpeechPcm(loud), loud, 'healthy-level speech is returned untouched');
});

test('hallucination filter strips watermarks, collapses 4x+ repetition loops, and preserves valid English "I mean"', () => {
  // Watermarks & 4x+ decoder loops are cleaned cleanly while 3x emphasis stays intact.
  assert.equal(filterSttHallucinations('Subtitles by the Amara.org community'), '');
  assert.equal(filterSttHallucinations('Open Settings. Subtitles by the Amara.org community.'), 'Open Settings.');
  assert.equal(filterSttHallucinations('yes yes yes yes yes'), 'yes');
  assert.equal(filterSttHallucinations('no, no, no'), 'no, no, no');

  // Short click (<240ms voiced) suppresses phantom "Thank you." even if speechRatio >= 0.08.
  assert.equal(filterSttHallucinations('Thank you.', {speechRatio: 0.25, hadSpeech: true, voicedMs: 120}), '');
  assert.equal(filterSttHallucinations('Thank you.', {speechRatio: 0.25, hadSpeech: true, voicedMs: 400}), 'Thank you.');

  // Valid English containing "I mean" must never be corrupted; punctuated self-correction still works.
  assert.equal(applySpokenCorrections('What do I mean by that?').text, 'What do I mean by that?');
  assert.equal(applySpokenCorrections('You know what I mean.').text, 'You know what I mean.');
  assert.equal(applySpokenCorrections('Open Safari, I mean Chrome').text, 'Open Chrome');
});

test('resolveOpenAiAudioUrl and buildCustomAudioAuthHeaders support OpenAI, Groq, Deepgram, Azure, and local endpoints', () => {
  // Auto-inserts /v1 on bare origins and Groq /openai, while preserving explicit full endpoint paths.
  assert.equal(resolveOpenAiAudioUrl('https://api.openai.com', '/audio/transcriptions'), 'https://api.openai.com/v1/audio/transcriptions');
  assert.equal(resolveOpenAiAudioUrl('https://api.groq.com/openai', '/audio/transcriptions'), 'https://api.groq.com/openai/v1/audio/transcriptions');
  assert.equal(resolveOpenAiAudioUrl('http://127.0.0.1:8000', '/audio/transcriptions'), 'http://127.0.0.1:8000/v1/audio/transcriptions');
  assert.equal(resolveOpenAiAudioUrl('http://127.0.0.1:8178/inference', '/audio/transcriptions'), 'http://127.0.0.1:8178/inference');
  assert.equal(resolveOpenAiAudioUrl('http://localhost:9000/asr', '/audio/transcriptions'), 'http://localhost:9000/asr');
  assert.equal(resolveOpenAiAudioUrl('https://api.deepgram.com', '/audio/transcriptions'), 'https://api.deepgram.com/v1/listen');
  assert.equal(
    resolveOpenAiAudioUrl('https://my-res.openai.azure.com/openai/deployments/whisper?api-version=2024-06-01', '/audio/transcriptions'),
    'https://my-res.openai.azure.com/openai/deployments/whisper/audio/transcriptions?api-version=2024-06-01',
  );
  assert.equal(
    resolveOpenAiAudioUrl('https://my-res.openai.azure.com/openai/deployments/whisper/audio/transcriptions?api-version=2024-06-01', '/audio/transcriptions'),
    'https://my-res.openai.azure.com/openai/deployments/whisper/audio/transcriptions?api-version=2024-06-01',
  );

  assert.deepEqual(buildCustomAudioAuthHeaders('https://api.openai.com/v1/audio/transcriptions', 'sk-1'), {Authorization: 'Bearer sk-1'});
  assert.deepEqual(buildCustomAudioAuthHeaders('https://api.deepgram.com/v1/listen', 'dg-1'), {Authorization: 'Token dg-1'});
  assert.deepEqual(buildCustomAudioAuthHeaders('https://my-res.openai.azure.com/openai/deployments/w/audio/transcriptions', 'az-1'), {'api-key': 'az-1'});
  assert.deepEqual(buildCustomAudioAuthHeaders('https://proxy.example/asr', 'k-1', 'x-api-key'), {'x-api-key': 'k-1'});
  assert.deepEqual(buildCustomAudioAuthHeaders('https://proxy.example/asr', 'k-1', 'X-Auth: Key'), {'X-Auth': 'Key k-1'});
  assert.deepEqual(buildCustomAudioAuthHeaders('http://127.0.0.1:8000/v1/audio/transcriptions', ''), {});
});

test('transcribeWithCustomOpenAi supports Deepgram, whisper.cpp /inference, transient 503 retry, and channel .ogg notes', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aux-speech-providers-'));
  const pcm = new Int16Array(8000);
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(Math.sin((i / 16_000) * 2 * Math.PI * 300) * 8000);
  const wav = encodeWavPcm(pcm, 16_000);

  let seenUrl = '';
  let seenHeaders: http.IncomingHttpHeaders = {};
  let seenBody = Buffer.alloc(0);
  let retryAttempts = 0;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      seenUrl = req.url ?? '';
      seenHeaders = req.headers;
      seenBody = Buffer.concat(chunks);
      if (seenUrl.startsWith('/v1/listen')) {
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify({results: {channels: [{detected_language: 'en', alternatives: [{transcript: 'Deepgram transcript ready'}]}]}}));
        return;
      }
      if (seenUrl === '/inference') {
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify({text: 'Whisper cpp inference works'}));
        return;
      }
      if (seenUrl === '/retry/v1/audio/transcriptions') {
        retryAttempts++;
        if (retryAttempts === 1) {
          res.writeHead(503, {'content-type': 'text/plain'});
          res.end('temporary overload');
          return;
        }
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify({text: 'Recovered after 503'}));
        return;
      }
      if (seenUrl === '/v1/audio/transcriptions') {
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify({text: 'Voice note from Telegram'}));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const origin = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Deepgram raw binary audio + Token auth + results.channels[0].alternatives[0].transcript.
    const dg = await transcribeWithCustomOpenAi(wav, {
      baseUrl: `${origin}/v1/listen`,
      apiKey: 'dg-secret',
      model: 'nova-3',
      language: 'en',
    });
    assert.equal(dg.text, 'Deepgram transcript ready');
    assert.equal(dg.language, 'en');
    assert.equal(seenHeaders.authorization, 'Token dg-secret');
    assert.equal(seenHeaders['content-type'], 'audio/wav');
    assert.match(seenUrl, /model=nova-3/);
    assert.match(seenUrl, /smart_format=true/);
    assert.equal(seenBody.subarray(0, 4).toString('ascii'), 'RIFF');

    // 2. whisper.cpp /inference preserves exact path and omits empty model.
    const cpp = await transcribeWithCustomOpenAi(wav, {
      baseUrl: `${origin}/inference`,
      model: '',
    });
    assert.equal(cpp.text, 'Whisper cpp inference works');
    assert.equal(seenUrl, '/inference');
    assert.ok(!seenBody.toString('latin1').includes('name="model"'));

    // 3. Transient 503 retries once and succeeds.
    const retried = await transcribeWithCustomOpenAi(wav, {
      baseUrl: `${origin}/retry/v1`,
      model: 'whisper-1',
    });
    assert.equal(retried.text, 'Recovered after 503');
    assert.equal(retryAttempts, 2);

    // 4. Channel voice note (.ogg) routes through configured Custom STT with audio/ogg MIME.
    const daemon = fakeDaemon(dir);
    patchSpeechConfig(daemon, {stt: {mode: 'custom', custom: {baseUrl: origin, model: 'whisper-1', language: 'en'}}}, 0);
    const oggFile = path.join(dir, 'voice.ogg');
    await writeFile(oggFile, Buffer.from('OggS-fake-opus-payload'));
    const channelText = await transcribeVoiceNote(daemon, oggFile, {accountId: 0});
    assert.equal(channelText, 'Voice note from Telegram');
    assert.ok(seenBody.toString('latin1').includes('audio/ogg'));
    assert.ok(seenBody.toString('latin1').includes('voice.ogg'));
  } finally {
    server.close();
    await rm(dir, {recursive: true, force: true});
  }
});

test('resolveOpenAiAudioUrl, connectedProviderForAudioUrl, normalizeIsoLanguageCode, and error extraction cover Vercel AI Gateway, Meta Muse, and ElevenLabs', () => {
  // Vercel AI Gateway normalizes bare origin, /v1, /v1/audio/*, /v4/ai, and /v3/ai cleanly.
  assert.equal(resolveOpenAiAudioUrl('https://ai-gateway.vercel.sh', '/audio/transcriptions'), 'https://ai-gateway.vercel.sh/v4/ai/transcription-model');
  assert.equal(resolveOpenAiAudioUrl('https://ai-gateway.vercel.sh/v1', '/audio/transcriptions'), 'https://ai-gateway.vercel.sh/v4/ai/transcription-model');
  assert.equal(resolveOpenAiAudioUrl('https://ai-gateway.vercel.sh/v1/', '/audio/speech'), 'https://ai-gateway.vercel.sh/v4/ai/speech-model');
  assert.equal(resolveOpenAiAudioUrl('https://ai-gateway.vercel.sh/v1/audio/transcriptions', '/audio/transcriptions'), 'https://ai-gateway.vercel.sh/v4/ai/transcription-model');
  assert.equal(resolveOpenAiAudioUrl('https://ai-gateway.vercel.sh/v1/audio/speech', '/audio/speech'), 'https://ai-gateway.vercel.sh/v4/ai/speech-model');
  assert.equal(resolveOpenAiAudioUrl('https://ai-gateway.vercel.sh/v4/ai', '/audio/speech'), 'https://ai-gateway.vercel.sh/v4/ai/speech-model');
  assert.equal(resolveOpenAiAudioUrl('https://ai-gateway.vercel.sh/v3/ai', '/audio/transcriptions'), 'https://ai-gateway.vercel.sh/v3/ai/transcription-model');
  assert.equal(resolveOpenAiAudioUrl('https://ai-gateway.vercel.sh/v4/ai/speech-model', '/audio/speech'), 'https://ai-gateway.vercel.sh/v4/ai/speech-model');

  // Meta Model API (Muse Voice Transcribe) routes all base/v1/asr variants to /v1/asr/transcribe.
  assert.equal(resolveOpenAiAudioUrl('https://api.meta.ai', '/audio/transcriptions'), 'https://api.meta.ai/v1/asr/transcribe');
  assert.equal(resolveOpenAiAudioUrl('https://api.meta.ai/v1', '/audio/transcriptions'), 'https://api.meta.ai/v1/asr/transcribe');
  assert.equal(resolveOpenAiAudioUrl('https://api.meta.ai/v1/asr', '/audio/transcriptions'), 'https://api.meta.ai/v1/asr/transcribe');
  assert.equal(resolveOpenAiAudioUrl('https://api.meta.ai/v1/asr/transcribe', '/audio/transcriptions'), 'https://api.meta.ai/v1/asr/transcribe');
  assert.equal(resolveOpenAiAudioUrl('https://api.meta.ai/v1/audio/transcriptions', '/audio/transcriptions'), 'https://api.meta.ai/v1/asr/transcribe');

  // ElevenLabs routes to /v1/speech-to-text and /v1/text-to-speech (preserving embedded voice IDs).
  assert.equal(resolveOpenAiAudioUrl('https://api.elevenlabs.io', '/audio/transcriptions'), 'https://api.elevenlabs.io/v1/speech-to-text');
  assert.equal(resolveOpenAiAudioUrl('https://api.elevenlabs.io/v1', '/audio/speech'), 'https://api.elevenlabs.io/v1/text-to-speech');
  assert.equal(
    resolveOpenAiAudioUrl('https://api.elevenlabs.io/v1/text-to-speech/JBFqnCBsd6RMkjVDRZzb', '/audio/speech'),
    'https://api.elevenlabs.io/v1/text-to-speech/JBFqnCBsd6RMkjVDRZzb',
  );
  assert.deepEqual(buildCustomAudioAuthHeaders('https://api.elevenlabs.io/v1/speech-to-text', 'el-key'), {'xi-api-key': 'el-key'});

  // Avoid doubling /audio/audio on partial /v1/audio base URLs.
  assert.equal(resolveOpenAiAudioUrl('https://api.openai.com/v1/audio', '/audio/transcriptions'), 'https://api.openai.com/v1/audio/transcriptions');
  assert.equal(resolveOpenAiAudioUrl('https://api.openai.com/v1/audio/', '/audio/speech'), 'https://api.openai.com/v1/audio/speech');

  // Connected Models provider reuse is strictly scoped to exact official HTTPS origins.
  assert.equal(connectedProviderForAudioUrl('https://ai-gateway.vercel.sh/v1'), 'vercel-ai-gateway');
  assert.equal(connectedProviderForAudioUrl('https://api.meta.ai/v1/asr/transcribe'), 'meta');
  assert.equal(connectedProviderForAudioUrl('https://api.openai.com/v1'), 'openai');
  assert.equal(connectedProviderForAudioUrl('https://api.groq.com/openai/v1'), 'groq');
  assert.equal(connectedProviderForAudioUrl('http://ai-gateway.vercel.sh/v1'), undefined);
  assert.equal(connectedProviderForAudioUrl('https://evil.example.com/ai-gateway.vercel.sh'), undefined);

  // BCP-47 region tags normalize cleanly to ISO-639 codes for OpenAI/Groq/ElevenLabs.
  assert.equal(normalizeIsoLanguageCode('en-US'), 'en');
  assert.equal(normalizeIsoLanguageCode('pt_BR'), 'pt');
  assert.equal(normalizeIsoLanguageCode('es'), 'es');
  assert.equal(normalizeIsoLanguageCode(''), undefined);

  // normalizeSpeechConfig preserves explicitly empty custom TTS voice (optional on Vercel/Deepgram/local).
  const emptyVoiceCfg = normalizeSpeechConfig({tts: {custom: {baseUrl: 'https://ai-gateway.vercel.sh/v4/ai', model: 'elevenlabs/eleven-v3', voice: ''}}});
  assert.equal(emptyVoiceCfg.tts.custom.voice, '');

  // JSON upstream error bodies extract clean human-readable messages instead of truncated JSON.
  const metaErr = JSON.stringify({
    sessionId: 'voyager/transcribe/AD4DD5F9A52F4D5FB2ABC4E00BD529C1',
    error: {code: null, param: null, type: 'invalid_request_error', message: "Both a 'request' and an 'audio' part are required"},
  });
  assert.equal(extractHttpErrorMessage(metaErr), "Both a 'request' and an 'audio' part are required");
  assert.equal(
    formatEndpointHttpError(400, 'https://api.meta.ai/v1/asr/transcribe', metaErr),
    "400 from api.meta.ai: Both a 'request' and an 'audio' part are required",
  );
});

test('Vercel AI Gateway STT and TTS endpoints work end-to-end (v4/v3 headers, JSON base64 audio, MIME sniffing, optional voice)', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aux-speech-vercel-'));
  const pcm = new Int16Array(16_000);
  for (let i = 3200; i < 12_800; i++) pcm[i] = Math.round(Math.sin((i / 16_000) * 2 * Math.PI * 330) * 10_000);
  const sampleWav = encodeWavPcm(pcm, 16_000);
  const fakeMp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64, 0x11)]);

  const calls: Array<{url: string; headers: Record<string, string>; body: Record<string, unknown>}> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const rawHeaders = new Headers(init?.headers);
    const headers: Record<string, string> = {};
    rawHeaders.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({url, headers, body});

    if (url.endsWith('/transcription-model')) {
      return new Response(JSON.stringify({text: 'Transcribed via Vercel AI Gateway', language: 'en'}), {
        status: 200,
        headers: {'content-type': 'application/json'},
      });
    }
    if (url.endsWith('/speech-model')) {
      const audioBytes = headers['ai-model-id'] === 'elevenlabs/eleven-v3' ? fakeMp3 : sampleWav;
      return new Response(JSON.stringify({audio: audioBytes.toString('base64'), warnings: []}), {
        status: 200,
        headers: {'content-type': 'application/json'},
      });
    }
    return new Response(JSON.stringify({error: {message: 'Not found'}}), {status: 404, headers: {'content-type': 'application/json'}});
  };

  try {
    // 1. Vercel AI Gateway STT from /v1 baseUrl with provider-prefixed OpenAI model.
    const sttRes = await transcribeWithCustomOpenAi(sampleWav, {
      baseUrl: 'https://ai-gateway.vercel.sh/v1',
      apiKey: 'vck_test_123',
      model: 'openai/gpt-4o-transcribe',
      language: 'en-US',
      prompt: 'Aux, Slipstream',
      fetchImpl: fakeFetch,
    });
    assert.equal(sttRes.text, 'Transcribed via Vercel AI Gateway');
    assert.equal(sttRes.language, 'en');
    assert.equal(calls[0]!.url, 'https://ai-gateway.vercel.sh/v4/ai/transcription-model');
    assert.equal(calls[0]!.headers.authorization, 'Bearer vck_test_123');
    assert.equal(calls[0]!.headers['ai-gateway-protocol-version'], '0.0.1');
    assert.equal(calls[0]!.headers['ai-gateway-auth-method'], 'api-key');
    assert.equal(calls[0]!.headers['ai-transcription-model-specification-version'], '4');
    assert.equal(calls[0]!.headers['ai-model-id'], 'openai/gpt-4o-transcribe');
    assert.equal(calls[0]!.body.mediaType, 'audio/wav');
    assert.equal(calls[0]!.body.audio, sampleWav.toString('base64'));
    assert.deepEqual(calls[0]!.body.providerOptions, {openai: {language: 'en', prompt: 'Aux, Slipstream'}});

    // 2. Non-OpenAI Vercel STT model omits OpenAI-specific providerOptions and respects /v3/ai spec version.
    await transcribeWithCustomOpenAi(sampleWav, {
      baseUrl: 'https://ai-gateway.vercel.sh/v3/ai',
      apiKey: 'vck_test_123',
      model: 'google/gemini-3.5-transcribe',
      language: 'en-US',
      fetchImpl: fakeFetch,
    });
    assert.equal(calls[1]!.url, 'https://ai-gateway.vercel.sh/v3/ai/transcription-model');
    assert.equal(calls[1]!.headers['ai-transcription-model-specification-version'], '3');
    assert.equal(calls[1]!.body.providerOptions, undefined);

    // 3. Vercel AI Gateway TTS decodes JSON base64 audio and sniffs real WAV / MP3 MIME types.
    const ttsWav = await testCustomTtsEndpoint({
      baseUrl: 'https://ai-gateway.vercel.sh/v1',
      apiKey: 'vck_test_123',
      model: 'openai/tts-1',
      voice: 'alloy',
      responseFormat: 'mp3',
      fetchImpl: fakeFetch,
    });
    assert.equal(ttsWav.ok, true);
    assert.equal(ttsWav.mimeType, 'audio/wav');
    assert.equal(ttsWav.bytes, sampleWav.length);
    assert.equal(calls[2]!.url, 'https://ai-gateway.vercel.sh/v4/ai/speech-model');
    assert.equal(calls[2]!.headers['ai-speech-model-specification-version'], '4');
    assert.equal(calls[2]!.headers['ai-model-id'], 'openai/tts-1');
    assert.equal(calls[2]!.body.voice, 'alloy');
    assert.equal(calls[2]!.body.outputFormat, 'mp3');
    assert.equal(calls[2]!.body.speed, undefined, 'default 1.0x speed is omitted for broad provider compatibility');

    // 4. Vercel AI Gateway TTS with empty voice (ElevenLabs model default) omits voice and includes non-1.0 speed.
    const daemon = fakeDaemon(dir);
    patchSpeechConfig(daemon, {
      tts: {mode: 'custom', rate: 1.25, custom: {baseUrl: 'https://ai-gateway.vercel.sh/v4/ai', model: 'elevenlabs/eleven-v3', voice: '', responseFormat: 'mp3'}},
    }, 0);
    const synth = await synthesizeSpeech(daemon, {text: 'Testing Vercel TTS.'}, {fetchImpl: fakeFetch});
    assert.equal(synth.engine, 'custom');
    assert.equal(synth.mimeType, 'audio/mpeg');
    assert.equal(calls[3]!.body.voice, undefined);
    assert.equal(calls[3]!.body.speed, 1.25);

    // 5. Empty JSON audio envelope or HTML error page raises a clear BAD_GATEWAY error rather than corrupt audio.
    const emptyJsonRes = await testCustomTtsEndpoint({
      baseUrl: 'https://ai-gateway.vercel.sh/v4/ai',
      apiKey: 'vck_test_123',
      model: 'openai/tts-1',
      voice: 'alloy',
      responseFormat: 'mp3',
      fetchImpl: async () => new Response(JSON.stringify({error: {message: 'Model unavailable'}}), {status: 200, headers: {'content-type': 'application/json'}}),
    });
    assert.equal(emptyJsonRes.ok, false);
    assert.match(emptyJsonRes.error ?? '', /Model unavailable/);

    const htmlRes = await testCustomTtsEndpoint({
      baseUrl: 'https://proxy.example.com/v1',
      apiKey: 'secret',
      model: 'tts-1',
      voice: 'alloy',
      responseFormat: 'mp3',
      fetchImpl: async () => new Response('<html>Sign in</html>', {status: 200, headers: {'content-type': 'text/html'}}),
    });
    assert.equal(htmlRes.ok, false);
    assert.match(htmlRes.error ?? '', /returned non-audio response/);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('Meta Model API (Muse Voice Transcribe) and ElevenLabs custom endpoints work end-to-end', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aux-speech-meta-'));
  const pcm = new Int16Array(16_000);
  for (let i = 3200; i < 12_800; i++) pcm[i] = Math.round(Math.sin((i / 16_000) * 2 * Math.PI * 330) * 10_000);
  const sampleWav = encodeWavPcm(pcm, 16_000);
  const fakeMp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64, 0x22)]);

  let seenMetaReqJson: Record<string, unknown> | undefined;
  let seenMetaAccept: string | undefined;
  let seenMetaAuth: string | undefined;
  let seenMetaHasAudio = false;
  let returnTurnsOnly = false;

  const metaFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    if (url === 'https://api.meta.ai/v1/asr/transcribe') {
      seenMetaAccept = headers.get('accept') ?? undefined;
      seenMetaAuth = headers.get('authorization') ?? undefined;
      const form = init?.body as FormData;
      const reqPart = form.get('request');
      const audioPart = form.get('audio');
      assert.ok(reqPart instanceof Blob, 'Meta ASR requires JSON request part');
      assert.ok(audioPart instanceof Blob, 'Meta ASR requires audio part');
      seenMetaReqJson = JSON.parse(await reqPart.text()) as Record<string, unknown>;
      seenMetaHasAudio = audioPart.size > 0;
      const payload = returnTurnsOnly
        ? {sessionId: 'ses_2', transcript: '', turns: [{transcript: 'First turn.'}, {text: 'Second turn.'}]}
        : {sessionId: 'ses_1', transcript: 'Hello from Muse Voice Transcribe', audioDurationMs: 1000, turns: []};
      return new Response(JSON.stringify(payload), {status: 200, headers: {'content-type': 'application/json'}});
    }
    if (url === 'https://api.elevenlabs.io/v1/speech-to-text') {
      assert.equal(headers.get('xi-api-key'), 'el-secret');
      const form = init?.body as FormData;
      assert.equal(form.get('model_id'), 'scribe_v2');
      assert.equal(form.get('language_code'), 'en');
      return new Response(JSON.stringify({text: 'ElevenLabs Scribe works', language_code: 'eng'}), {status: 200, headers: {'content-type': 'application/json'}});
    }
    if (url === 'https://api.elevenlabs.io/v1/text-to-speech/JBFqnCBsd6RMkjVDRZzb') {
      assert.equal(headers.get('xi-api-key'), 'el-secret');
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      assert.equal(body.model_id, 'eleven_flash_v2_5');
      return new Response(fakeMp3, {status: 200, headers: {'content-type': 'audio/mpeg'}});
    }
    return new Response('Not found', {status: 404});
  };

  try {
    // 1. Meta Muse STT via https://api.meta.ai/v1 resolves to /v1/asr/transcribe and sends multipart request + audio.
    const museStt = await transcribeWithCustomOpenAi(sampleWav, {
      baseUrl: 'https://api.meta.ai/v1',
      apiKey: 'meta-key-1',
      model: '',
      fetchImpl: metaFetch,
    });
    assert.equal(museStt.text, 'Hello from Muse Voice Transcribe');
    assert.equal(seenMetaAccept, 'application/json');
    assert.equal(seenMetaAuth, 'Bearer meta-key-1');
    assert.equal(seenMetaHasAudio, true);
    assert.deepEqual(seenMetaReqJson, {
      model: 'muse-voice-transcribe-1.0',
      audioEncoding: 'WAV',
      mode: 'PUSH_TO_TALK',
    });

    // 2. Meta Muse STT with .ogg channel audio sends audioEncoding: OGG_OPUS and supports turns array fallback.
    returnTurnsOnly = true;
    const museOgg = await transcribeWithCustomOpenAi(Buffer.from('OggS-opus'), {
      baseUrl: 'https://api.meta.ai/v1/asr/transcribe',
      apiKey: 'meta-key-1',
      model: 'muse-voice-transcribe-1.0',
      mimeType: 'audio/ogg',
      filename: 'note.ogg',
      fetchImpl: metaFetch,
    });
    assert.equal(museOgg.text, 'First turn. Second turn.');
    assert.equal(seenMetaReqJson?.audioEncoding, 'OGG_OPUS');

    // 3. Slipstream/dictation transcribeAudio routes pcm16 cleanly to configured Meta Muse endpoint.
    returnTurnsOnly = false;
    const daemon = fakeDaemon(dir);
    patchSpeechConfig(daemon, {
      stt: {mode: 'custom', custom: {baseUrl: 'https://api.meta.ai/v1', model: 'muse-voice-transcribe-1.0', language: ''}},
    }, 0);
    const liveRes = await transcribeAudio(daemon, {accountId: 0, pcm16: pcm, sampleRate: 16_000, engine: 'custom'}, {fetchImpl: metaFetch});
    assert.equal(liveRes.engine, 'custom');
    assert.equal(liveRes.text, 'Hello from Muse Voice Transcribe');

    // 4. ElevenLabs STT & TTS route natively with xi-api-key and model_id.
    const elStt = await transcribeWithCustomOpenAi(sampleWav, {
      baseUrl: 'https://api.elevenlabs.io/v1',
      apiKey: 'el-secret',
      model: 'scribe_v2',
      language: 'en-US',
      fetchImpl: metaFetch,
    });
    assert.equal(elStt.text, 'ElevenLabs Scribe works');
    assert.equal(elStt.language, 'eng');

    const elTts = await testCustomTtsEndpoint({
      baseUrl: 'https://api.elevenlabs.io/v1',
      apiKey: 'el-secret',
      model: 'eleven_flash_v2_5',
      voice: 'JBFqnCBsd6RMkjVDRZzb',
      responseFormat: 'mp3',
      fetchImpl: metaFetch,
    });
    assert.equal(elTts.ok, true);
    assert.equal(elTts.mimeType, 'audio/mpeg');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('custom STT normalizes BCP-47 language for OpenAI-compatible endpoints, honors authHeader overrides, and isolates keys across hosts in speech.testCustomEndpoint', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aux-speech-rpc-'));
  const pcm = new Int16Array(8_000);
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(Math.sin((i / 16_000) * 2 * Math.PI * 220) * 6000);
  const sampleWav = encodeWavPcm(pcm, 16_000);

  let seenOpenAiFormLang: string | null = null;
  let seenDeepgramUrl = '';
  let seenVercelCustomHeader: string | null = null;
  let seenVercelAuthMethod: string | null = null;
  let seenMetaCustomHeader: string | null = null;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    if (url === 'https://api.openai.com/v1/audio/transcriptions') {
      const form = init?.body as FormData;
      seenOpenAiFormLang = form.get('language') as string | null;
      return new Response(JSON.stringify({text: 'OpenAI OK'}), {status: 200, headers: {'content-type': 'application/json'}});
    }
    if (url.startsWith('https://api.deepgram.com/v1/listen')) {
      seenDeepgramUrl = url;
      return new Response(JSON.stringify({results: {channels: [{alternatives: [{transcript: 'DG OK'}]}]}}), {status: 200, headers: {'content-type': 'application/json'}});
    }
    if (url === 'https://ai-gateway.vercel.sh/v4/ai/transcription-model') {
      seenVercelCustomHeader = headers.get('x-ai-gateway-api-key');
      seenVercelAuthMethod = headers.get('ai-gateway-auth-method');
      return new Response(JSON.stringify({text: 'Vercel custom header OK'}), {status: 200, headers: {'content-type': 'application/json'}});
    }
    if (url === 'https://api.meta.ai/v1/asr/transcribe') {
      seenMetaCustomHeader = headers.get('x-api-key');
      return new Response(JSON.stringify({transcript: 'Meta custom header OK'}), {status: 200, headers: {'content-type': 'application/json'}});
    }
    return new Response('Not found', {status: 404});
  };

  await transcribeWithCustomOpenAi(sampleWav, {baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-1', model: 'whisper-1', language: 'en-US', fetchImpl: mockFetch});
  assert.equal(seenOpenAiFormLang, 'en', 'OpenAI-compatible multipart must strip BCP-47 region subtag');

  await transcribeWithCustomOpenAi(sampleWav, {baseUrl: 'https://api.deepgram.com/v1', apiKey: 'dg-1', model: 'nova-3', language: 'en-US', fetchImpl: mockFetch});
  assert.match(seenDeepgramUrl, /language=en-US/, 'Deepgram preserves full BCP-47 language tag');

  await transcribeWithCustomOpenAi(sampleWav, {baseUrl: 'https://ai-gateway.vercel.sh/v1', apiKey: 'vck_1', model: 'openai/whisper-1', authHeader: 'x-ai-gateway-api-key', fetchImpl: mockFetch});
  assert.equal(seenVercelCustomHeader, 'vck_1');
  assert.equal(seenVercelAuthMethod, null, 'explicit authHeader override omits default api-key auth method header');

  await transcribeWithCustomOpenAi(sampleWav, {baseUrl: 'https://api.meta.ai/v1', apiKey: 'meta-1', model: 'muse-voice-transcribe-1.0', authHeader: 'x-api-key', fetchImpl: mockFetch});
  assert.equal(seenMetaCustomHeader, 'meta-1');

  // Verify speech.testCustomEndpoint via tRPC caller:
  // 1) op:// reference never leaks raw "Bearer op://..." over the wire.
  // 2) Cross-host test never forwards a saved key from a previous host to a different host.
  let seenAuthOnNewHost: string | undefined;
  let seenAuthOnOpTest: string | undefined;
  const targetServer = http.createServer((req, res) => {
    seenAuthOnNewHost = req.headers.authorization;
    seenAuthOnOpTest = req.headers.authorization;
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({text: 'Reached'}));
  });
  await new Promise<void>(resolve => targetServer.listen(0, '127.0.0.1', resolve));
  const addr = targetServer.address();
  assert.ok(addr && typeof addr === 'object');
  const newHostUrl = `http://127.0.0.1:${addr.port}/v1`;

  try {
    const daemon = fakeDaemon(dir);
    (daemon as unknown as {logger: Record<string, () => void>}).logger = {info: () => {}, warn: () => {}, error: () => {}, debug: () => {}};
    // Stub launcher so 1Password reference resolution is tested deterministically without touching real `op`.
    daemon.launcher = ((_file: string, args: string[], opts?: {onStdout?: (chunk: Buffer) => void; onStderr?: (chunk: Buffer) => void}) => {
      const ref = args.at(-1) ?? '';
      if (ref.endsWith('/good')) {
        opts?.onStdout?.(Buffer.from('resolved-op-secret'));
        return {done: Promise.resolve({exitCode: 0, signal: null}), kill: () => {}};
      }
      opts?.onStderr?.(Buffer.from('[ERROR] could not find item'));
      return {done: Promise.resolve({exitCode: 1, signal: null}), kill: () => {}};
    }) as Daemon['launcher'];
    // Point saved STT config at a different host (example.com) so testing newHostUrl is a cross-host test.
    patchSpeechConfig(daemon, {
      stt: {mode: 'custom', custom: {baseUrl: 'https://old-host.example.com/v1', model: 'whisper-1', language: ''}},
    }, 0);
    const core = createCore(daemon);
    const speechRouter = core.router(createSpeechNamespace(core, daemon, {} as Bindings));
    const caller = speechRouter.createCaller({
      req: undefined,
      honoCtx: undefined,
      resHeaders: undefined,
      clientKind: undefined,
    });

    // Cross-host test against local server must succeed cleanly without leaking any saved remote key.
    seenAuthOnNewHost = 'sentinel';
    const crossHostRes = await (caller as unknown as {
      testCustomEndpoint(input: Record<string, unknown>): Promise<{ok: boolean; error?: string}>;
    }).testCustomEndpoint({
      accountId: 0,
      target: 'stt',
      baseUrl: newHostUrl,
      model: 'whisper-1',
    });
    assert.equal(crossHostRes.ok, true);
    assert.equal(seenAuthOnNewHost, undefined);

    // Passing a failing op:// reference must return {ok: false} and never transmit raw op:// over HTTP.
    seenAuthOnOpTest = undefined;
    const opFailRes = await (caller as unknown as {
      testCustomEndpoint(input: Record<string, unknown>): Promise<{ok: boolean; error?: string}>;
    }).testCustomEndpoint({
      accountId: 0,
      target: 'stt',
      baseUrl: newHostUrl,
      model: 'whisper-1',
      apiKey: 'op://Vault/Speech/missing',
    });
    assert.equal(opFailRes.ok, false);
    assert.equal(seenAuthOnOpTest, undefined, 'raw op:// reference must never be sent over HTTP');
    assert.match(opFailRes.error ?? '', /1Password/i);

    // When `op` is installed on the host, a valid op:// reference resolves through launcher and sends the secret.
    if (existsSync('/opt/homebrew/bin/op') || existsSync('/usr/local/bin/op')) {
      seenAuthOnOpTest = undefined;
      const opOkRes = await (caller as unknown as {
        testCustomEndpoint(input: Record<string, unknown>): Promise<{ok: boolean; error?: string}>;
      }).testCustomEndpoint({
        accountId: 0,
        target: 'stt',
        baseUrl: newHostUrl,
        model: 'whisper-1',
        apiKey: 'op://Vault/Speech/good',
      });
      assert.equal(opOkRes.ok, true);
      assert.equal(seenAuthOnOpTest, 'Bearer resolved-op-secret');
    }
  } finally {
    targetServer.close();
    await rm(dir, {recursive: true, force: true});
  }
});

test('speech.updateConfig clears stale speech key on host switch, preserves key on same-host edit and initial setup, and falls back to connected Vercel/Meta Models keys', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aux-speech-hostswitch-'));
  const daemon = fakeDaemon(dir);
  const noop = () => {};
  (daemon as unknown as {logger: Record<string, () => void>}).logger = {info: noop, warn: noop, error: noop, debug: noop};
  const creds = new Map<string, {type: 'api_key'; key: string}>([
    ['vercel-ai-gateway', {type: 'api_key', key: 'vck-connected-models-key'}],
    ['meta', {type: 'api_key', key: 'meta-connected-models-key'}],
  ]);
  registerSpeechCredentialManager(daemon, () => ({
    credentials: {
      get: id => creds.get(id),
      setAsync: async (id, cred) => { creds.set(id, cred); },
      removeAsync: async id => { creds.delete(id); },
    },
    getApiKeyForProvider: async id => creds.get(id)?.key,
  }));
  const bindings = {} as Bindings;

  let seenNewHostAuth: string | undefined;
  const localServer = http.createServer((req, res) => {
    seenNewHostAuth = req.headers.authorization;
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({text: 'Local OK'}));
  });
  await new Promise<void>(resolve => localServer.listen(0, '127.0.0.1', resolve));
  const addr = localServer.address();
  assert.ok(addr && typeof addr === 'object');
  const localUrl = `http://127.0.0.1:${addr.port}/v1`;

  try {
    const core = createCore(daemon);
    const speechRouter = core.router(createSpeechNamespace(core, daemon, bindings));
    const caller = speechRouter.createCaller({
      req: undefined,
      honoCtx: undefined,
      resHeaders: undefined,
      clientKind: undefined,
    }) as unknown as {
      setApiKey(input: Record<string, unknown>): Promise<{credentials: {sttHasKey: boolean}}>;
      updateConfig(input: Record<string, unknown>): Promise<{config: ReturnType<typeof readSpeechConfig>}>;
      testCustomEndpoint(input: Record<string, unknown>): Promise<{ok: boolean; error?: string}>;
    };

    // 1. Initial setup: saving key before setting first baseUrl preserves the key.
    await caller.setApiKey({accountId: 0, target: 'stt', apiKey: 'sk-openai-initial'});
    await caller.updateConfig({accountId: 0, stt: {custom: {baseUrl: 'https://api.openai.com/v1', model: 'whisper-1'}}});
    assert.equal(await resolveSpeechApiKey(daemon, bindings, 'stt', 0), 'sk-openai-initial');

    // 2. Same-host path/model edit preserves the saved OpenAI key.
    await caller.updateConfig({
      accountId: 0,
      stt: {custom: {baseUrl: 'https://api.openai.com/v1/audio/transcriptions', model: 'gpt-4o-transcribe'}},
    });
    assert.equal(await resolveSpeechApiKey(daemon, bindings, 'stt', 0), 'sk-openai-initial');

    // 3. Switching to Vercel AI Gateway clears the stale OpenAI key and falls back to the connected Vercel Models key.
    await caller.updateConfig({
      accountId: 0,
      stt: {custom: {baseUrl: 'https://ai-gateway.vercel.sh/v4/ai', model: 'openai/whisper-1'}},
    });
    assert.equal(creds.get(SPEECH_STT_CREDENTIAL_ID), undefined, 'stale OpenAI speech key must be cleared on host switch');
    assert.equal(await resolveSpeechApiKey(daemon, bindings, 'stt', 0), 'vck-connected-models-key');

    // 4. Switching to Meta Muse falls back to the connected Meta Models key.
    await caller.updateConfig({
      accountId: 0,
      stt: {custom: {baseUrl: 'https://api.meta.ai/v1/asr/transcribe', model: 'muse-voice-transcribe-1.0'}},
    });
    assert.equal(await resolveSpeechApiKey(daemon, bindings, 'stt', 0), 'meta-connected-models-key');

    // 5. Setting a dedicated speech key, then switching to localhost clears it so no remote key leaks to localhost.
    await caller.setApiKey({accountId: 0, target: 'stt', apiKey: 'meta-dedicated-speech'});
    assert.equal(await resolveSpeechApiKey(daemon, bindings, 'stt', 0), 'meta-dedicated-speech');
    await caller.updateConfig({accountId: 0, stt: {custom: {baseUrl: localUrl, model: 'whisper-1'}}});
    assert.equal(creds.get(SPEECH_STT_CREDENTIAL_ID), undefined);
    seenNewHostAuth = 'sentinel';
    const localTest = await caller.testCustomEndpoint({accountId: 0, target: 'stt'});
    assert.equal(localTest.ok, true);
    assert.equal(seenNewHostAuth, undefined, 'switching to localhost must not leak prior remote key');
  } finally {
    localServer.close();
    await rm(dir, {recursive: true, force: true});
  }
});
