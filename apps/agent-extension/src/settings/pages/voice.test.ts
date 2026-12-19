// Unit and component tests for Settings › Voice rules (voice.ts) and UI (Voice.tsx):
// language-aware STT ordering, voice label formatting, Custom API validation/save/error,
// fixed-width trailing slot states, disabled-radio Why explanation, and immediate delete fallback.
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {
  activeDictationEngineLabel,
  customEndpointDescription,
  downloadErrorText,
  downloadProgressText,
  formatVoiceLabel,
  localCliSttDescription,
  modelDescription,
  orderSttModels,
  settingsDictationEngineLabel,
  validateCustomEndpoint,
  voicesForEngine,
  type SpeechCatalogEntry,
  type SpeechStatus,
} from './voice.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'matchMedia', 'requestAnimationFrame', 'cancelAnimationFrame'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class {observe() {} disconnect() {}}});

const {createServer} = await import('vite');
const vite: ViteDevServer = await createServer({
  configFile: false,
  root: path.join(import.meta.dirname, '../../..'),
  appType: 'custom',
  logLevel: 'error',
  server: {middlewareMode: true, hmr: false, ws: false},
  optimizeDeps: {noDiscovery: true, include: []},
});
const {Voice} = (await vite.ssrLoadModule('/src/settings/pages/Voice.tsx')) as typeof import('./Voice.tsx');
const {standInEnv} = (await vite.ssrLoadModule('/src/settings/stand-in.ts')) as typeof import('../stand-in.ts');
const {act, createElement} = await import('react');
const {createRoot} = await import('react-dom/client');

after(() => vite.close());

const STT_ENTRIES: SpeechCatalogEntry[] = [
  {id: 'parakeet-tdt-0.6b-v3', kind: 'stt', architecture: 'nemo-transducer', name: 'Parakeet TDT 0.6B v3', shortName: 'Parakeet v3', license: 'CC-BY-4.0', sizeBytes: 487_211_443, installedBytes: 0, installed: false, updateAvailable: false, languageCount: 25},
  {id: 'whisper-large-v3-turbo', kind: 'stt', architecture: 'whisper', name: 'Whisper Large v3 Turbo', shortName: 'Whisper Turbo', license: 'MIT', sizeBytes: 563_790_207, installedBytes: 0, installed: false, updateAvailable: false, languageCount: 99},
  {id: 'whisper-base', kind: 'stt', architecture: 'whisper', name: 'Whisper Base', shortName: 'Whisper Base', license: 'MIT', sizeBytes: 207_557_382, installedBytes: 0, installed: false, updateAvailable: false, languageCount: 99},
];

test('orderSttModels puts Parakeet v3 first for European languages and Whisper Turbo first for non-European languages', () => {
  assert.deepEqual(
    orderSttModels(STT_ENTRIES, ['en-US', 'de']).map(m => m.id),
    ['parakeet-tdt-0.6b-v3', 'whisper-large-v3-turbo', 'whisper-base'],
  );
  assert.deepEqual(
    orderSttModels(STT_ENTRIES, ['ja-JP', 'en-US']).map(m => m.id),
    ['whisper-large-v3-turbo', 'parakeet-tdt-0.6b-v3', 'whisper-base'],
  );
});

test('voice formatting, descriptions, download states, Custom API validation, and active engine label follow Voice IA', () => {
  assert.equal(modelDescription(STT_ENTRIES[0]!), 'Fastest · 25 European languages · 487 MB');
  assert.equal(modelDescription(STT_ENTRIES[1]!), 'Most accurate · 99 languages · 564 MB');
  assert.equal(modelDescription(STT_ENTRIES[2]!), 'Compact · 99 languages · 208 MB');

  assert.equal(
    downloadProgressText({modelId: 'kokoro-v1-int8', phase: 'downloading-model', downloadedBytes: 41_000_000, totalBytes: 132_000_000, percent: 31, speedBytesPerSec: 1_000_000}),
    'Downloading… 41 of 132 MB',
  );
  assert.equal(
    downloadProgressText({modelId: 'kokoro-v1-int8', phase: 'verifying', downloadedBytes: 132_000_000, totalBytes: 132_000_000, percent: 96, speedBytesPerSec: 0}),
    'Checking…',
  );
  assert.equal(
    downloadErrorText({modelId: 'kokoro-v1-int8', phase: 'error', errorCode: 'no-space', neededBytes: 330_000_000, freeBytes: 120_000_000, downloadedBytes: 0, totalBytes: 132_000_000, percent: 0, speedBytesPerSec: 0}),
    'Not enough space: needs 330 MB, 120 MB free.',
  );
  assert.equal(
    downloadErrorText({modelId: 'kokoro-v1-int8', phase: 'error', errorCode: 'checksum', downloadedBytes: 0, totalBytes: 132_000_000, percent: 0, speedBytesPerSec: 0}),
    'The download didn’t match. Try again.',
  );
  assert.equal(
    downloadErrorText({modelId: 'kokoro-v1-int8', phase: 'error', errorCode: 'network', downloadedBytes: 0, totalBytes: 132_000_000, percent: 0, speedBytesPerSec: 0}),
    'Download stopped. Check your connection.',
  );

  assert.equal(customEndpointDescription('', 'whisper-1'), 'Your OpenAI-compatible endpoint');
  assert.equal(customEndpointDescription('http://127.0.0.1:8880/v1', 'kokoro'), '127.0.0.1:8880 · kokoro');
  assert.equal(validateCustomEndpoint({baseUrl: 'http://localhost:8880/v1', model: 'kokoro', voice: 'af_heart', requireVoice: true}), undefined);
  assert.equal(validateCustomEndpoint({baseUrl: 'http://127.0.0.1:8178/inference', model: ''}), undefined);
  assert.equal(validateCustomEndpoint({baseUrl: 'http://127.0.0.1:8000/v1', model: ''}), undefined);
  assert.equal(validateCustomEndpoint({baseUrl: 'https://my-res.openai.azure.com/openai/deployments/whisper/audio/transcriptions?api-version=2024-06-01', model: ''}), undefined);
  assert.equal(validateCustomEndpoint({baseUrl: 'ftp://example.com', model: 'kokoro'}), 'Enter a valid http:// or https:// URL.');
  assert.equal(validateCustomEndpoint({baseUrl: 'https://api.example.com/v1', model: ''}), 'Enter a model ID.');
  // Vercel AI Gateway, Meta Muse, Deepgram, and ElevenLabs custom endpoint validation rules.
  assert.equal(validateCustomEndpoint({baseUrl: 'https://ai-gateway.vercel.sh/v1', model: 'openai/whisper-1'}), undefined);
  assert.equal(validateCustomEndpoint({baseUrl: 'https://ai-gateway.vercel.sh/v4/ai', model: ''}), 'Enter a model ID.');
  assert.equal(validateCustomEndpoint({baseUrl: 'https://ai-gateway.vercel.sh/v4/ai', model: 'elevenlabs/eleven-v3', voice: '', requireVoice: true}), undefined);
  assert.equal(validateCustomEndpoint({baseUrl: 'https://api.meta.ai/v1/asr/transcribe', model: 'muse-voice-transcribe-1.0'}), undefined);
  assert.equal(validateCustomEndpoint({baseUrl: 'https://api.meta.ai/v1', model: ''}), undefined);
  assert.equal(validateCustomEndpoint({baseUrl: 'https://api.deepgram.com/v1/speak', model: 'aura-2-thalia-en', voice: '', requireVoice: true}), undefined);
  assert.equal(validateCustomEndpoint({baseUrl: 'https://api.elevenlabs.io/v1/text-to-speech/JBFqnCBsd6RMkjVDRZzb', model: 'eleven_flash_v2_5', voice: '', requireVoice: true}), undefined);
  assert.equal(validateCustomEndpoint({baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini-tts', voice: '', requireVoice: true}), 'Enter a voice name.');

  assert.equal(formatVoiceLabel({id: 'af_heart', name: 'Heart', locale: 'en-US', engine: 'kokoro'}, 'en'), 'Heart (English, US)');
  assert.equal(formatVoiceLabel({id: 'bf_emma', name: 'Emma', locale: 'en-GB', engine: 'kokoro'}, 'en'), 'Emma (English, UK)');

  const sorted = voicesForEngine([
    {id: 'jf_alpha', name: 'Alpha', locale: 'ja-JP', engine: 'kokoro'},
    {id: 'af_heart', name: 'Heart', locale: 'en-US', engine: 'kokoro'},
    {id: 'Samantha', name: 'Samantha', locale: 'en-US', engine: 'macos-say'},
  ], 'local', ['en-US']);
  assert.deepEqual(sorted.map(v => v.id), ['af_heart', 'jf_alpha']);

  // activeDictationEngineLabel must never name an undownloaded model.
  const baseStatus = {
    runtime: {installed: false, version: '2.0.4', sizeBytes: 32_000_000, license: 'Apache-2.0'},
    catalog: {tts: [], stt: STT_ENTRIES},
    config: {
      version: 1,
      tts: {mode: 'system', modelId: 'kokoro-v1-int8', voice: '', rate: 1, skipCodeBlocks: true, selectionRevision: 0, custom: {baseUrl: '', model: '', voice: '', responseFormat: 'mp3'}},
      stt: {mode: 'local', modelId: 'parakeet-tdt-0.6b-v3', language: '', stripFillers: true, applyCorrections: true, selectionRevision: 0, custom: {baseUrl: '', model: '', language: ''}},
    },
  } as unknown as SpeechStatus;
  assert.equal(activeDictationEngineLabel(baseStatus), 'macOS');
  assert.equal(settingsDictationEngineLabel(baseStatus), 'Apple On-Device');
  const readyStatus = {
    ...baseStatus,
    runtime: {...baseStatus.runtime, installed: true},
    catalog: {tts: [], stt: [{...STT_ENTRIES[0]!, installed: true}, {...STT_ENTRIES[1]!, installed: true}, STT_ENTRIES[2]!]},
  } as SpeechStatus;
  assert.equal(activeDictationEngineLabel(readyStatus), 'Parakeet v3');
  assert.equal(settingsDictationEngineLabel(readyStatus), 'Parakeet v3');
  assert.equal(settingsDictationEngineLabel({...readyStatus, config: {...readyStatus.config, stt: {...readyStatus.config.stt, modelId: 'whisper-large-v3-turbo'}}}), 'Whisper Turbo');
  assert.equal(settingsDictationEngineLabel({...readyStatus, detectedCliStt: 'whisper-server', config: {...readyStatus.config, stt: {...readyStatus.config.stt, mode: 'local-cli'}}}), 'Local Whisper');
  assert.equal(settingsDictationEngineLabel({...readyStatus, config: {...readyStatus.config, stt: {...readyStatus.config.stt, mode: 'custom', custom: {baseUrl: 'https://api.openai.com/v1'}}}}), 'Custom API');
  assert.equal(localCliSttDescription('whisper-server'), 'Warm local server (whisper-server)');
  assert.equal(localCliSttDescription('whisper-cli'), 'Detected on this Mac (whisper-cli)');
});

test('Voice page renders Read aloud and Dictation radio groups, explains disabled radios, downloads & auto-switches, links to Slipstream, and saves Custom API with error feedback', async () => {
  const navigated: unknown[][] = [];
  const env = standInEnv({
    speechTestError: '401 from api.example.com: the key was refused.',
    speech: {detectedCliStt: 'whisper-server'},
    navigate: (...args) => void navigated.push(args),
  });
  const host = browser.document.createElement('div');
  browser.document.body.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);

  await act(async () => {
    root.render(createElement(Voice, {env}));
    await new Promise(resolve => setTimeout(resolve, 30));
  });

  // Both sections exist with radio groups and unique data-settings-field targets for Custom API.
  assert.ok(host.querySelector('[data-settings-id="read-aloud"]'));
  assert.ok(host.querySelector('[data-settings-id="dictation"]'));
  assert.ok(host.querySelector('[data-settings-field="Custom read aloud API"]'));
  assert.ok(host.querySelector('[data-settings-field="Custom dictation API"]'));
  const radios = [...host.querySelectorAll('[role="radio"]')] as unknown as HTMLButtonElement[];
  const kokoroRadio = radios.find(r => r.textContent?.includes('Kokoro 82M'));
  assert.ok(kokoroRadio);
  assert.equal(kokoroRadio.getAttribute('aria-disabled'), 'true');
  assert.equal(kokoroRadio.getAttribute('aria-checked'), 'false');

  // Dictation clarifies on-device streaming, warm local whisper-server, and links cleanly to Slipstream.
  const macDictationRadio = radios.find(r => r.textContent?.includes('macOS dictation'));
  assert.ok(macDictationRadio?.textContent?.includes('Built in · on-device streaming'));
  const whisperServerRadio = radios.find(r => r.textContent?.includes('Warm local server (whisper-server)'));
  assert.ok(whisperServerRadio);
  const slipstreamRow = ([...host.querySelectorAll('button.settings-row--pressable')] as unknown as HTMLButtonElement[])
    .find(row => row.textContent?.includes('Slipstream by Aux'));
  assert.ok(slipstreamRow);
  assert.ok(slipstreamRow.textContent?.includes('next time you turn the mic on'));
  assert.equal(slipstreamRow.querySelector('.settings-row__state')?.textContent, 'Off');
  await act(async () => slipstreamRow.click());
  assert.deepEqual(navigated, [['experiments', {focusField: 'Slipstream by Aux'}]]);

  // Clicking an undownloaded radio explains why inline on the row itself (zero inter-group gap element).
  await act(async () => kokoroRadio.click());
  assert.ok(kokoroRadio.textContent?.includes('Download Kokoro 82M to use it.'));
  assert.equal(host.querySelector('.settings-voice__why'), null);

  // Clicking Download installs Kokoro 82M and auto-switches radio to checked.
  const downloadBtns = ([...host.querySelectorAll('button')] as unknown as HTMLButtonElement[]).filter(b => b.textContent?.trim() === 'Download');
  assert.ok(downloadBtns.length >= 4);
  await act(async () => {
    downloadBtns[0]!.click();
    await new Promise(resolve => setTimeout(resolve, 30));
  });
  const updatedKokoroRadio = ([...host.querySelectorAll('[role="radio"]')] as unknown as HTMLButtonElement[]).find(r => r.textContent?.includes('Kokoro 82M'));
  assert.equal(updatedKokoroRadio?.getAttribute('aria-checked'), 'true');
  // Ready model shows RowMenu (⋯) and no loose trash icon.
  assert.ok(host.querySelector('button[aria-label="More actions for Kokoro 82M"]'));

  // Preview button is 32px non--sm beside the Voice Select.
  const previewBtn = host.querySelector('.settings-voice__preview') as unknown as HTMLButtonElement | null;
  assert.ok(previewBtn);
  assert.ok(!previewBtn.className.includes('kit-button--sm'));

  // Custom API Dialog disables Save with Why when URL is empty, validates on blur, saves even on 401, prefixes "Saved.", and switches Cancel -> Close.
  const setUpBtn = ([...host.querySelectorAll('button')] as unknown as HTMLButtonElement[]).find(b => b.textContent?.trim() === 'Set up…');
  assert.ok(setUpBtn);
  await act(async () => setUpBtn.click());
  const dialog = host.querySelector('dialog');
  assert.ok(dialog);
  assert.ok(dialog.textContent?.includes('Replies are sent here to be read aloud.'));
  const saveBtnInitial = ([...dialog.querySelectorAll('button')] as unknown as HTMLButtonElement[]).find(b => b.textContent?.includes('Save'));
  assert.ok(saveBtnInitial?.disabled, 'Save starts disabled until Base URL is filled');
  assert.ok(dialog.textContent?.includes('Enter a base URL.'));
  const urlInput = dialog.querySelector('input[type="url"]') as unknown as HTMLInputElement;
  assert.ok(urlInput);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!;
    setter.call(urlInput, 'https://api.example.com/v1');
    urlInput.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  const saveBtn = ([...dialog.querySelectorAll('button')] as unknown as HTMLButtonElement[]).find(b => b.textContent?.includes('Save'));
  assert.ok(saveBtn && !saveBtn.disabled);
  await act(async () => {
    saveBtn.click();
    await new Promise(resolve => setTimeout(resolve, 30));
  });
  assert.ok(dialog.textContent?.includes('Saved. 401 from api.example.com: the key was refused.'));
  assert.ok(([...dialog.querySelectorAll('button')] as unknown as HTMLButtonElement[]).some(b => b.textContent?.trim() === 'Close'));
  // Config stayed saved in daemon even though connection test failed.
  assert.ok(env.calls.some(entry => entry[0] === 'speech.updateConfig'));

  act(() => root.unmount());
  host.remove();
});

test('Custom API dialog provides quick presets, standalone Test without saving, inline key Change, and Custom TTS Preview', async () => {
  const env = standInEnv({
    speech: {
      credentials: {ttsHasKey: false, ttsKeyIsReference: false, sttHasKey: true, sttKeyIsReference: false},
      config: {
        version: 1,
        tts: {mode: 'custom', modelId: 'kokoro-v1-int8', voice: '', rate: 1, skipCodeBlocks: true, selectionRevision: 1, custom: {baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro', voice: 'af_heart', responseFormat: 'wav'}},
        stt: {mode: 'system', modelId: 'parakeet-tdt-0.6b-v3', language: '', stripFillers: true, applyCorrections: true, selectionRevision: 0, custom: {baseUrl: '', model: 'whisper-1', language: '', authHeader: 'x-api-key'}},
      },
    },
  });
  const host = browser.document.createElement('div');
  browser.document.body.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);

  await act(async () => {
    root.render(createElement(Voice, {env}));
    await new Promise(resolve => setTimeout(resolve, 30));
  });

  // Custom TTS mode exposes the Voice row with Preview button and sends engine: 'custom'.
  const previewBtn = host.querySelector('.settings-voice__preview') as unknown as HTMLButtonElement | null;
  assert.ok(previewBtn, 'Custom TTS mode should render Preview button');
  await act(async () => {
    previewBtn.click();
    await new Promise(resolve => setTimeout(resolve, 20));
  });
  const synthCall = env.calls.find(entry => entry[0] === 'speech.synthesize');
  assert.ok(synthCall);
  assert.equal((synthCall[1] as {engine?: string}).engine, 'custom');

  // Open Custom Dictation API dialog (the second Set up…/Edit… custom button).
  const customButtons = ([...host.querySelectorAll('button')] as unknown as HTMLButtonElement[])
    .filter(b => b.textContent?.trim() === 'Set up…' || b.textContent?.trim() === 'Edit…');
  assert.equal(customButtons.length, 2);
  await act(async () => customButtons[1]!.click());

  const dialog = host.querySelector('dialog')!;
  assert.ok(dialog);
  // Saved key shows both Change and Remove buttons without requiring destructive delete first.
  const changeKeyBtn = ([...dialog.querySelectorAll('button')] as unknown as HTMLButtonElement[]).find(b => b.textContent?.trim() === 'Change');
  assert.ok(changeKeyBtn, 'saved key should offer inline Change button');
  await act(async () => changeKeyBtn.click());
  assert.ok(dialog.querySelector('input[aria-label="API key"]'), 'clicking Change should reveal inline key input');

  // Clicking Groq preset populates Base URL & model, and standalone Test runs without mutating config.
  const groqPreset = ([...dialog.querySelectorAll('button')] as unknown as HTMLButtonElement[]).find(b => b.textContent?.trim() === 'Groq');
  assert.ok(groqPreset);
  await act(async () => groqPreset.click());
  const urlInput = dialog.querySelector('input[type="url"]') as unknown as HTMLInputElement;
  assert.equal(urlInput.value, 'https://api.groq.com/openai/v1');

  const updatesBeforeTest = env.calls.filter(entry => entry[0] === 'speech.updateConfig').length;
  const testBtn = ([...dialog.querySelectorAll('button')] as unknown as HTMLButtonElement[]).find(b => b.textContent?.trim() === 'Test');
  assert.ok(testBtn && !testBtn.disabled);
  await act(async () => {
    testBtn.click();
    await new Promise(resolve => setTimeout(resolve, 30));
  });
  assert.ok(dialog.textContent?.includes('Connected (42 ms)'));
  assert.equal(env.calls.filter(entry => entry[0] === 'speech.updateConfig').length, updatesBeforeTest, 'Test must not mutate saved config');
  const testCall = env.calls.find(entry => entry[0] === 'speech.testCustomEndpoint');
  assert.ok(testCall);
  assert.equal((testCall[1] as {authHeader?: string}).authHeader, '', 'Test must send empty authHeader when preset cleared a previously saved authHeader');

  act(() => root.unmount());
  host.remove();
});

test('Custom API dialogs support Vercel AI Gateway and Meta Muse presets, preserve keys on same-host edits, and allow empty voice on Vercel TTS', async () => {
  const env = standInEnv({
    speech: {
      credentials: {ttsHasKey: true, ttsKeyIsReference: false, sttHasKey: true, sttKeyIsReference: false},
      config: {
        version: 1,
        tts: {mode: 'custom', modelId: 'kokoro-v1-int8', voice: '', rate: 1, skipCodeBlocks: true, selectionRevision: 1, custom: {baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini-tts', voice: 'alloy', responseFormat: 'mp3'}},
        stt: {mode: 'custom', modelId: 'parakeet-tdt-0.6b-v3', language: '', stripFillers: true, applyCorrections: true, selectionRevision: 1, custom: {baseUrl: 'https://api.openai.com/v1', model: 'whisper-1', language: ''}},
      },
    },
  });
  const host = browser.document.createElement('div');
  browser.document.body.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  const inputSetter = Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!;

  await act(async () => {
    root.render(createElement(Voice, {env}));
    await new Promise(resolve => setTimeout(resolve, 30));
  });

  // 1. Open Custom Dictation API dialog -> editing model on same host preserves saved Keychain key (no speech.setApiKey).
  const editBtns = ([...host.querySelectorAll('button')] as unknown as HTMLButtonElement[]).filter(b => b.textContent?.trim() === 'Edit…');
  assert.equal(editBtns.length, 2);
  await act(async () => editBtns[1]!.click());
  let dialog = host.querySelector('dialog')!;
  const modelInput = ([...dialog.querySelectorAll('input[type="text"]')] as unknown as HTMLInputElement[])[0]!;
  await act(async () => {
    inputSetter.call(modelInput, 'gpt-4o-transcribe');
    modelInput.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  const saveSameHost = ([...dialog.querySelectorAll('button')] as unknown as HTMLButtonElement[]).find(b => b.textContent?.trim() === 'Save')!;
  await act(async () => {
    saveSameHost.click();
    await new Promise(resolve => setTimeout(resolve, 30));
  });
  assert.equal(env.calls.some(entry => entry[0] === 'speech.setApiKey'), false, 'same-host edit must not overwrite saved key');

  // 2. Reopen Dictation dialog -> clicking Meta Muse preset populates URL + model AND reveals key replacement input (different host).
  const editBtns2 = ([...host.querySelectorAll('button')] as unknown as HTMLButtonElement[]).filter(b => b.textContent?.trim() === 'Edit…');
  await act(async () => editBtns2[1]!.click());
  dialog = host.querySelector('dialog')!;
  const musePreset = ([...dialog.querySelectorAll('button')] as unknown as HTMLButtonElement[]).find(b => b.textContent?.trim() === 'Meta Muse');
  assert.ok(musePreset, 'Dictation dialog should offer Meta Muse preset');
  await act(async () => musePreset.click());
  assert.equal((dialog.querySelector('input[type="url"]') as unknown as HTMLInputElement).value, 'https://api.meta.ai/v1/asr/transcribe');
  assert.equal(([...dialog.querySelectorAll('input[type="text"]')] as unknown as HTMLInputElement[])[0]!.value, 'muse-voice-transcribe-1.0');
  assert.ok(dialog.querySelector('input[aria-label="API key"]'), 'switching to a different host preset should expose key input');
  assert.ok(([...dialog.querySelectorAll('button')] as unknown as HTMLButtonElement[]).some(b => b.textContent?.trim() === 'Remove'), 'replacing key row should still offer Remove');

  // Clicking Vercel preset populates Vercel AI Gateway URL + provider-prefixed model; saving with blank key clears stale OpenAI key before testing.
  const vercelSttPreset = ([...dialog.querySelectorAll('button')] as unknown as HTMLButtonElement[]).find(b => b.textContent?.trim() === 'Vercel');
  assert.ok(vercelSttPreset, 'Dictation dialog should offer Vercel preset');
  await act(async () => vercelSttPreset.click());
  assert.equal((dialog.querySelector('input[type="url"]') as unknown as HTMLInputElement).value, 'https://ai-gateway.vercel.sh/v4/ai');
  assert.equal(([...dialog.querySelectorAll('input[type="text"]')] as unknown as HTMLInputElement[])[0]!.value, 'openai/whisper-1');
  const callsBeforeHostSwitchSave = env.calls.length;
  const saveStt = ([...dialog.querySelectorAll('button')] as unknown as HTMLButtonElement[]).find(b => b.textContent?.trim() === 'Save')!;
  await act(async () => {
    saveStt.click();
    await new Promise(resolve => setTimeout(resolve, 30));
  });
  const hostSwitchCalls = env.calls.slice(callsBeforeHostSwitchSave);
  const clearIdx = hostSwitchCalls.findIndex(entry => entry[0] === 'speech.setApiKey' && (entry[1] as {apiKey?: unknown}).apiKey === null);
  const testIdx = hostSwitchCalls.findIndex(entry => entry[0] === 'speech.testCustomEndpoint');
  assert.ok(clearIdx >= 0 && testIdx > clearIdx, 'switching host with blank key must clear old host key before testing');
  assert.ok(host.textContent?.includes('ai-gateway.vercel.sh · openai/whisper-1'));

  // 3. Open Custom Read Aloud API dialog -> manually typing a different host URL reveals inline key input too.
  const editBtns3 = ([...host.querySelectorAll('button')] as unknown as HTMLButtonElement[]).filter(b => b.textContent?.trim() === 'Edit…');
  await act(async () => editBtns3[0]!.click());
  dialog = host.querySelector('dialog')!;
  const ttsUrlInput = dialog.querySelector('input[type="url"]') as unknown as HTMLInputElement;
  assert.equal(dialog.querySelector('input[aria-label="API key"]'), null, 'saved key starts collapsed on same host');
  await act(async () => {
    inputSetter.call(ttsUrlInput, 'https://proxy.example.com/v1');
    ttsUrlInput.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  assert.ok(dialog.querySelector('input[aria-label="API key"]'), 'manually entering a different host URL should reveal inline key input');

  // Vercel preset allows clearing Voice for ElevenLabs model default and shows "Default" on Voice row.
  const vercelTtsPreset = ([...dialog.querySelectorAll('button')] as unknown as HTMLButtonElement[]).find(b => b.textContent?.trim() === 'Vercel');
  assert.ok(vercelTtsPreset, 'Read aloud dialog should offer Vercel preset');
  await act(async () => vercelTtsPreset.click());
  const textInputs = [...dialog.querySelectorAll('input[type="text"]')] as unknown as HTMLInputElement[];
  assert.equal((dialog.querySelector('input[type="url"]') as unknown as HTMLInputElement).value, 'https://ai-gateway.vercel.sh/v4/ai');
  assert.equal(textInputs[0]!.value, 'openai/tts-1');
  assert.equal(textInputs[1]!.value, 'alloy');
  await act(async () => {
    inputSetter.call(textInputs[0]!, 'elevenlabs/eleven-v3');
    textInputs[0]!.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
    inputSetter.call(textInputs[1]!, '');
    textInputs[1]!.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  const saveTts = ([...dialog.querySelectorAll('button')] as unknown as HTMLButtonElement[]).find(b => b.textContent?.trim() === 'Save')!;
  assert.equal(saveTts.disabled, false, 'Vercel TTS must allow saving with blank voice');
  await act(async () => {
    saveTts.click();
    await new Promise(resolve => setTimeout(resolve, 30));
  });
  assert.equal(host.querySelector('.settings-voice__custom-voice')?.textContent, 'Default');

  act(() => root.unmount());
  host.remove();
});
