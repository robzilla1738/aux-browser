// Page translation keep-alive port & BFCache lifecycle (S3): never hold an extension port open on idle,
// no-op, finished, cancelled, or pagehide-navigating pages.
import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import {installRegistry, type ContentChrome, type Feature} from './registry.ts';

const browser = new Window({url: 'https://example.com/', width: 1000, height: 800, settings: {disableIframePageLoading: true}});
const {document} = browser;

const activePageHideListeners = new Set<unknown>();
const rawAdd = browser.addEventListener.bind(browser);
const rawRemove = browser.removeEventListener.bind(browser);
const trackedAdd = (...args: Parameters<typeof rawAdd>) => {
  if (args[0] === 'pagehide') activePageHideListeners.add(args[1]);
  return rawAdd(...args);
};
const trackedRemove = (...args: Parameters<typeof rawRemove>) => {
  if (args[0] === 'pagehide') activePageHideListeners.delete(args[1]);
  return rawRemove(...args);
};

for (const name of ['window', 'document', 'navigator', 'location', 'Node', 'Element', 'HTMLElement', 'HTMLInputElement', 'Text', 'Comment', 'MutationObserver', 'getComputedStyle', 'innerWidth', 'innerHeight'] as const) {
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : (browser as unknown as Record<string, unknown>)[name], configurable: true, writable: true});
}
Object.defineProperty(globalThis, 'addEventListener', {value: trackedAdd, configurable: true, writable: true});
Object.defineProperty(globalThis, 'removeEventListener', {value: trackedRemove, configurable: true, writable: true});

let connectCalls = 0;
let openPorts = 0;
let lastPort: {disconnected: boolean; disconnect(): void} | undefined;

const chrome = {
  runtime: {
    id: 'ext',
    getURL: (path: string) => `chrome-extension://ext/${path}`,
    sendMessage: async () => undefined,
    onMessage: {addListener() {}, removeListener() {}},
    connect(info: {name: string}) {
      assert.equal(info.name, 'translate-page-keep-alive');
      connectCalls += 1;
      openPorts += 1;
      const port = {
        disconnected: false,
        disconnect() {
          if (port.disconnected) return;
          port.disconnected = true;
          openPorts -= 1;
        },
      };
      lastPort = port;
      return port;
    },
  },
  storage: {local: {get: async () => ({})}, onChanged: {addListener() {}, removeListener() {}}},
  i18n: {detectLanguage: async () => ({languages: [{language: 'en'}]})},
} as unknown as ContentChrome;

const registry = installRegistry(() => {});
await import('./translate.ts');
const translate = registry.starters.get('translate')!({chrome, send: async () => undefined}) as Feature & {
  message(message: Record<string, unknown>, menuAt?: {x: number; y: number}): Promise<unknown>;
};

after(() => {
  translate.dispose();
  delete (globalThis as {Translator?: unknown}).Translator;
  browser.close();
});

function resetCounters() {
  connectCalls = 0;
  openPorts = 0;
  lastPort = undefined;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

test('no-op, unavailable, and empty-page translations open zero keep-alive ports', async () => {
  resetCounters();
  document.documentElement.lang = 'en';
  document.body.innerHTML = '<p>Hello world</p>';

  // Translator unavailable
  delete (globalThis as {Translator?: unknown}).Translator;
  const unavailable = await translate.message({type: 'translate:page-start', token: 't0', targetLanguage: 'fr'}) as {errorMessage?: string};
  assert.ok(unavailable.errorMessage);
  assert.deepEqual([connectCalls, openPorts, activePageHideListeners.size], [0, 0, 0]);

  // Same source and target language (no-op)
  (globalThis as {Translator?: unknown}).Translator = {
    availability: async () => 'available',
    create: async () => ({translate: async (s: string) => s}),
  };
  const noop = await translate.message({type: 'translate:page-start', token: 't1', targetLanguage: 'en', sourceLanguage: 'en'}) as {errorMessage?: string};
  assert.equal(noop.errorMessage, undefined);
  assert.deepEqual([connectCalls, openPorts, activePageHideListeners.size], [0, 0, 0]);

  // Empty page (no translatable text)
  document.body.innerHTML = '';
  const empty = await translate.message({type: 'translate:page-start', token: 't2', targetLanguage: 'fr', sourceLanguage: 'en'}) as {errorMessage?: string};
  assert.ok(empty.errorMessage);
  assert.deepEqual([connectCalls, openPorts, activePageHideListeners.size], [0, 0, 0]);
});

test('active translation holds keep-alive only during translation and disconnects cleanly on completion', async () => {
  resetCounters();
  document.body.innerHTML = '<p>Hello world</p>';
  const gate = deferred<string>();
  let openDuringTranslate = -1;
  (globalThis as {Translator?: unknown}).Translator = {
    availability: async () => 'available',
    create: async () => ({
      async translate() {
        openDuringTranslate = openPorts;
        return gate.promise;
      },
    }),
  };

  const pending = translate.message({type: 'translate:page-start', token: 't3', targetLanguage: 'fr', sourceLanguage: 'en'});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(connectCalls, 1);
  assert.equal(openDuringTranslate, 1);
  assert.equal(openPorts, 1);
  assert.equal(activePageHideListeners.size, 1);

  gate.resolve('Bonjour le monde');
  const reply = await pending as {token: string; errorMessage?: string};
  assert.deepEqual(reply, {token: 't3'});
  assert.equal(document.body.textContent, 'Bonjour le monde');
  assert.deepEqual([openPorts, activePageHideListeners.size], [0, 0]);
});

test('pagehide synchronously disconnects keep-alive port mid-translation so BFCache stays eligible', async () => {
  resetCounters();
  document.body.innerHTML = '<p>Keep BFCache clean</p>';
  const gate = deferred<string>();
  (globalThis as {Translator?: unknown}).Translator = {
    availability: async () => 'available',
    create: async () => ({translate: () => gate.promise}),
  };

  const pending = translate.message({type: 'translate:page-start', token: 't4', targetLanguage: 'de', sourceLanguage: 'en'});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(openPorts, 1);
  const port = lastPort!;

  // pagehide must disconnect the port synchronously inside dispatchEvent, before BFCache eligibility is checked.
  browser.dispatchEvent(new browser.Event('pagehide'));
  assert.equal(port.disconnected, true, 'port disconnected synchronously during pagehide');
  assert.equal(openPorts, 0);
  assert.equal(activePageHideListeners.size, 0);

  gate.resolve('Should not be written after abort');
  await pending;
  assert.equal(document.body.textContent, 'Keep BFCache clean');
  assert.deepEqual([openPorts, activePageHideListeners.size], [0, 0]);
});

test('pagehide while Translator.create is pending destroys the engine and never opens a port', async () => {
  resetCounters();
  document.body.innerHTML = '<p>Pending engine</p>';
  const engineGate = deferred<{translate(s: string): Promise<string>; destroy(): void}>();
  let destroyed = false;
  (globalThis as {Translator?: unknown}).Translator = {
    availability: async () => 'available',
    create: () => engineGate.promise,
  };

  const pending = translate.message({type: 'translate:page-start', token: 't5', targetLanguage: 'es', sourceLanguage: 'en'});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(connectCalls, 0);
  assert.equal(activePageHideListeners.size, 1);

  browser.dispatchEvent(new browser.Event('pagehide'));
  assert.equal(activePageHideListeners.size, 0);

  engineGate.resolve({
    translate: async s => s,
    destroy() { destroyed = true; },
  });
  await pending;
  assert.equal(destroyed, true);
  assert.deepEqual([connectCalls, openPorts, activePageHideListeners.size], [0, 0, 0]);
});

test('translate:page-cancel disconnects keep-alive immediately without waiting for pending translate()', async () => {
  resetCounters();
  document.body.innerHTML = '<p>Cancel me</p>';
  const gate = deferred<string>();
  (globalThis as {Translator?: unknown}).Translator = {
    availability: async () => 'available',
    create: async () => ({translate: () => gate.promise}),
  };

  const pending = translate.message({type: 'translate:page-start', token: 't6', targetLanguage: 'ja', sourceLanguage: 'en'});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(openPorts, 1);

  await translate.message({type: 'translate:page-cancel', token: 't6'});
  assert.equal(openPorts, 0, 'cancel immediately releases keep-alive port');
  assert.equal(activePageHideListeners.size, 0);

  gate.resolve('Ignored');
  await pending;
  assert.equal(document.body.textContent, 'Cancel me');
});

test('overlapping start disconnects the first port without disturbing the second run', async () => {
  resetCounters();
  document.body.innerHTML = '<p>Race check</p>';
  const gate1 = deferred<string>();
  const gate2 = deferred<string>();
  let calls = 0;
  (globalThis as {Translator?: unknown}).Translator = {
    availability: async () => 'available',
    create: async () => ({
      translate: () => (++calls === 1 ? gate1.promise : gate2.promise),
    }),
  };

  const run1 = translate.message({type: 'translate:page-start', token: 'r1', targetLanguage: 'fr', sourceLanguage: 'en'});
  await new Promise(resolve => setImmediate(resolve));
  const port1 = lastPort!;
  assert.equal(openPorts, 1);

  const run2 = translate.message({type: 'translate:page-start', token: 'r2', targetLanguage: 'de', sourceLanguage: 'en'});
  await new Promise(resolve => setImmediate(resolve));
  const port2 = lastPort!;
  assert.equal(port1.disconnected, true);
  assert.equal(port2.disconnected, false);
  assert.equal(openPorts, 1);

  // Settling run1 must not disconnect run2's port.
  gate1.resolve('First');
  await run1;
  assert.equal(port2.disconnected, false);
  assert.equal(openPorts, 1);

  gate2.resolve('Zweite');
  await run2;
  assert.equal(port2.disconnected, true);
  assert.deepEqual([openPorts, activePageHideListeners.size], [0, 0]);
  assert.equal(document.body.textContent, 'Zweite');
});
