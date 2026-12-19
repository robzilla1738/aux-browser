// End-to-end tRPC tests against the built daemon for speech.status, Keychain credential isolation
// (service:speech-tts / service:speech-stt), models.listSettingsInventory exclusion, custom endpoint
// routing with Keychain secrets, and missing-model self-healing.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

function makeToneWav() {
  const sampleRate = 16_000;
  const numSamples = sampleRate;
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 3200; i < 12_800; i++) {
    buf.writeInt16LE(Math.round(Math.sin((i / sampleRate) * 2 * Math.PI * 300) * 10_000), 44 + i * 2);
  }
  return buf;
}

const trpcQuery = async (daemon, proc, input) => {
  const qs = input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify(input))}`;
  const res = await daemon.authorized('GET', `/trpc/${proc}${qs}`);
  assert.equal(res.status, 200, `${proc} failed (${res.status}): ${res.text}`);
  return res.body.result.data;
};

const trpcMutate = async (daemon, proc, input) => {
  const res = await daemon.authorized('POST', `/trpc/${proc}`, {body: input});
  assert.equal(res.status, 200, `${proc} failed (${res.status}): ${res.text}`);
  return res.body.result.data;
};

test('built daemon speech namespace isolates Keychain keys, routes custom endpoints, and self-heals missing models', async () => {
  const wav = makeToneWav();
  let seenTtsAuth;
  let seenSttAuth;
  const customServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      if (req.url === '/v1/audio/speech') {
        seenTtsAuth = req.headers.authorization;
        res.writeHead(200, {'content-type': 'audio/wav'});
        res.end(wav);
        return;
      }
      if (req.url === '/v1/audio/transcriptions') {
        seenSttAuth = req.headers.authorization;
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify({text: 'Custom key verified'}));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise(resolve => customServer.listen(0, '127.0.0.1', resolve));
  const addr = customServer.address();
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  const daemon = await startTestDaemon();
  try {
    const dictation = await trpcQuery(daemon, 'speech.status', {dictationOnly: true});
    const initial = await trpcQuery(daemon, 'speech.status');
    assert.deepEqual(dictation, {
      config: {stt: {mode: 'system', modelId: initial.config.stt.modelId, custom: {baseUrl: initial.config.stt.custom.baseUrl}}},
      detectedCliStt: initial.detectedCliStt,
      runtime: {installed: initial.runtime.installed},
      catalog: {stt: initial.catalog.stt.map(({id, shortName, installed}) => ({id, shortName, installed}))},
    });
    assert.equal(initial.config.tts.mode, 'system');
    assert.equal(initial.config.stt.mode, 'system');
    assert.equal(initial.credentials.ttsHasKey, false);
    assert.equal(initial.credentials.sttHasKey, false);
    assert.equal(initial.catalog.tts.length, 1);
    assert.equal(initial.catalog.stt.length, 3);

    // Store custom TTS key and an op:// STT key reference via Keychain credential store.
    const ttsSecret = 'sk-aux-tts-only-secret-999';
    const sttRef = 'op://Aux/SpeechSTT/credential';
    await trpcMutate(daemon, 'speech.setApiKey', {target: 'tts', apiKey: ttsSecret});
    await trpcMutate(daemon, 'speech.setApiKey', {target: 'stt', apiKey: sttRef});

    const afterKeys = await trpcQuery(daemon, 'speech.status');
    assert.equal(afterKeys.credentials.ttsHasKey, true);
    assert.equal(afterKeys.credentials.ttsKeyIsReference, false);
    assert.equal(afterKeys.credentials.sttHasKey, true);
    assert.equal(afterKeys.credentials.sttKeyIsReference, true);
    assert.ok(!JSON.stringify(afterKeys).includes(ttsSecret), 'raw TTS secret must never appear in speech.status');
    assert.ok(!JSON.stringify(afterKeys).includes(sttRef), 'raw STT reference must never appear in speech.status');

    // Service keys must NOT pollute the LLM Models settings inventory.
    const inventory = await trpcQuery(daemon, 'models.listSettingsInventory', {accountId: 0});
    assert.ok(!JSON.stringify(inventory).includes('speech-tts'), 'service:speech-tts must be hidden from Models inventory');
    assert.ok(!JSON.stringify(inventory).includes('speech-stt'), 'service:speech-stt must be hidden from Models inventory');

    // Configure custom TTS and verify synthesis sends the Keychain secret automatically.
    await trpcMutate(daemon, 'speech.updateConfig', {
      tts: {mode: 'custom', custom: {baseUrl, model: 'kokoro-api', voice: 'af_heart', responseFormat: 'wav'}},
      stt: {mode: 'custom', custom: {baseUrl, model: 'whisper-api', language: 'en'}},
    });
    const speechJson = readFileSync(path.join(daemon.home, 'control/u/0/speech.json'), 'utf8');
    assert.ok(!speechJson.includes(ttsSecret), 'speech.json must never contain API keys');
    assert.ok(!speechJson.includes(sttRef), 'speech.json must never contain secret references');

    const ttsTest = await trpcMutate(daemon, 'speech.testCustomEndpoint', {target: 'tts'});
    assert.equal(ttsTest.ok, true);
    assert.equal(seenTtsAuth, `Bearer ${ttsSecret}`);

    const synth = await trpcMutate(daemon, 'speech.synthesize', {text: 'Keychain test audio.'});
    assert.equal(synth.engine, 'custom');
    assert.equal(seenTtsAuth, `Bearer ${ttsSecret}`);

    // Replace STT key with a plain secret and verify transcription sends it via Keychain.
    const sttSecret = 'sk-aux-stt-only-secret-777';
    await trpcMutate(daemon, 'speech.setApiKey', {target: 'stt', apiKey: sttSecret});
    const sttRes = await trpcMutate(daemon, 'speech.transcribe', {audioBase64: wav.toString('base64')});
    assert.equal(sttRes.engine, 'custom');
    assert.equal(sttRes.text, 'Custom key verified');
    assert.equal(seenSttAuth, `Bearer ${sttSecret}`);

    // Self-heal missing local model back to macOS System voice/dictation.
    await trpcMutate(daemon, 'speech.updateConfig', {
      tts: {mode: 'local', modelId: 'kokoro-v1-int8'},
      stt: {mode: 'local', modelId: 'parakeet-tdt-0.6b-v3'},
    });
    const healed = await trpcQuery(daemon, 'speech.status');
    assert.equal(healed.config.tts.mode, 'system');
    assert.equal(healed.config.stt.mode, 'system');
    assert.equal(healed.fallbackNotice?.tts, 'missing');
    assert.equal(healed.fallbackNotice?.stt, 'missing');

    // Removing keys clears Keychain presence cleanly.
    const cleared = await trpcMutate(daemon, 'speech.setApiKey', {target: 'tts', apiKey: null});
    assert.equal(cleared.credentials.ttsHasKey, false);

    // Multi-account isolation: when a signed-in account (accountId=1) is current, omitted accountId
    // resolves to currentAccountId (1), not account 0, while account 0 remains untouched on system.
    const acct1 = daemon.running.daemon.data.accounts.addAccount({
      name: 'Signed-in user',
      provider: 'aux',
      mode: 'cloud',
      userId: 'user-speech-1',
      email: 'speech@example.com',
    });
    assert.equal(acct1.id, 1);
    daemon.running.daemon.data.accounts.setCurrentAccountId(1);

    const acct1TtsSecret = 'sk-acct1-tts-secret-42';
    const acct1SttSecret = 'sk-acct1-stt-secret-42';
    await trpcMutate(daemon, 'speech.setApiKey', {accountId: 1, target: 'tts', apiKey: acct1TtsSecret});
    await trpcMutate(daemon, 'speech.setApiKey', {accountId: 1, target: 'stt', apiKey: acct1SttSecret});
    await trpcMutate(daemon, 'speech.updateConfig', {
      accountId: 1,
      tts: {mode: 'custom', custom: {baseUrl, model: 'acct1-tts', voice: 'alloy', responseFormat: 'wav'}},
      stt: {mode: 'custom', custom: {baseUrl, model: 'acct1-stt', language: 'en'}},
    });

    // Omitting accountId resolves to currentAccountId (1) across status, synthesize, and transcribe.
    const statusDefault = await trpcQuery(daemon, 'speech.status');
    const selected = await trpcQuery(daemon, 'speech.status', {dictationOnly: true});
    assert.equal(selected.config.stt.mode, 'custom');
    assert.equal(selected.config.stt.custom.baseUrl, baseUrl);
    assert.equal((await trpcQuery(daemon, 'speech.status', {accountId: 0, dictationOnly: true})).config.stt.mode, 'system');
    assert.equal(statusDefault.config.tts.mode, 'custom');
    assert.equal(statusDefault.config.tts.custom.model, 'acct1-tts');
    assert.equal(statusDefault.credentials.ttsHasKey, true);
    assert.equal(statusDefault.credentials.sttHasKey, true);

    seenTtsAuth = undefined;
    const synthDefault = await trpcMutate(daemon, 'speech.synthesize', {text: 'Account one audio.'});
    assert.equal(synthDefault.engine, 'custom');
    assert.equal(seenTtsAuth, `Bearer ${acct1TtsSecret}`);

    seenSttAuth = undefined;
    const sttDefault = await trpcMutate(daemon, 'speech.transcribe', {audioBase64: wav.toString('base64')});
    assert.equal(sttDefault.engine, 'custom');
    assert.equal(seenSttAuth, `Bearer ${acct1SttSecret}`);

    // Account 0 remains isolated on system mode without account 1's TTS key.
    const statusZero = await trpcQuery(daemon, 'speech.status', {accountId: 0});
    assert.equal(statusZero.config.tts.mode, 'system');
    assert.equal(statusZero.credentials.ttsHasKey, false);
  } finally {
    await daemon.close();
    customServer.close();
  }
});
