import assert from 'node:assert/strict';
import {test} from 'node:test';
import {cleanStem, meansNothing, proposalRequest, splitName, suggestion} from './download-names.ts';
import {createDownloadNamer, PROPOSAL_LIMIT_MS} from './downloads.ts';
import {BURST, createHistoryCleanup, METADATA_EVERY_MS, METADATA_KEY, syncProfileMetadata} from './housekeeping.ts';
import {languageOf, supportedLanguage} from './languages.ts';
import {createLasso, SETTINGS_FRESH_MS, settingsKey, type KnownSettings} from './lasso.ts';
import {createLease} from './lease.ts';
import {createRelay, EMPTY_RELAY, MAX_ATTACHMENTS, PageMoved, ReferenceLost, REFUSALS, type Reference, type RelayState} from './relay.ts';
import {createState} from './state.ts';
import {counter, fakeBrowser, fakeClock, fakePort, settle} from './testing/fakes.ts';
import {createTranslation, pageAddress, STALE_REPLY, type Translations} from './translation.ts';

const openLease = () => createLease({uuid: counter(), isServiceWorker: true});
const stateOf = () => createState(fakeBrowser().wake().chrome.storage.session, openLease());

// ---- Download names (section 14)

test('a name means nothing: generic words, ids, camera and messenger patterns, long codes', () => {
  for (const stem of ['', 'download', 'Download (3)', 'file-12', 'untitled_2024 01', 'IMG_4821', 'PXL_20261112_101500', 'WhatsApp Image 2026-11-12', 'WhatsApp Image 2026-11-12 at 10.15.00', 'DSC01234', '3f2b8c1e-9a4d-4e2b-8f6a-1c2d3e4f5a6b', '9f86d081884c7d65', 'a1b22c333d4444e55555f'])
    assert.equal(meansNothing(stem), true, stem);
  for (const stem of ['Quarterly report', 'invoice-2026-11', 'file cabinet plans', 'IMG tutorial', 'downloadable', 'abcdefghijklmnop12', '2026'])
    assert.equal(meansNothing(stem), false, stem);
});

test('the extension is the last one, with .tar kept in front of it', () => {
  assert.deepEqual(splitName('archive.tar.gz'), {stem: 'archive', extension: '.tar.gz'});
  assert.deepEqual(splitName('folder/download (2).PDF'), {stem: 'download (2)', extension: '.PDF'});
  assert.deepEqual(splitName('notes'), {stem: 'notes', extension: ''});
  assert.deepEqual(splitName('.env'), {stem: '.env', extension: ''});
  assert.deepEqual(splitName('data.backup-file'), {stem: 'data.backup-file', extension: ''});
});

test("the daemon's stem is cleaned, and a suggestion that still means nothing leaves the original name", () => {
  assert.equal(cleanStem('  ..Q3: results / "final"\u0007\n draft  '), 'Q3 results final draft');
  assert.equal(cleanStem('x'.repeat(200)).length, 80);
  assert.equal(cleanStem(42), '');
  assert.deepEqual(suggestion('download.tar.gz', {stem: 'Linux kernel sources'}), {filename: 'Linux kernel sources.tar.gz', conflictAction: 'uniquify'});
  assert.deepEqual(suggestion('download.TAR.GZ', {stem: 'Linux kernel sources.tar.gz'}), {filename: 'Linux kernel sources.TAR.GZ', conflictAction: 'uniquify'});
  assert.equal(suggestion('download.pdf', {stem: '"Plan.pdf.pdf"'})?.filename, 'Plan.pdf');
  assert.equal(suggestion('download.pdf', {stem: `"${'x'.repeat(78)}.pdf"`})?.filename, `${'x'.repeat(78)}.pdf`);
  assert.equal(suggestion('download.pdf', {stem: 'download.pdf'}), undefined);
  assert.equal(suggestion('download.pdf', {stem: '.pdf'}), undefined);
  assert.equal(suggestion('download.pdf', {stem: 'file'}), undefined);
  assert.equal(suggestion('download.pdf', {}), undefined);
});

test('the request carries each field cut to its limit and the address without its query', () => {
  const request = proposalRequest(
    {accountId: 7, profileId: 'p', requestId: 'r'},
    {filename: 'download.pdf', mime: 'application/pdf', url: 'https://files.example/a/b.pdf?token=secret#x', referrer: 'https://shop.example/orders', pageTitle: 't'.repeat(400), excerpt: 'e'.repeat(3000)},
  );
  assert.equal(request.url, 'https://files.example/a/b.pdf');
  assert.equal(request.sourceHost, 'shop.example');
  assert.deepEqual([request.pageTitle!.length, request.excerpt!.length], [300, 2000]);
  assert.equal(proposalRequest({accountId: 7, profileId: 'p', requestId: 'r'}, {filename: 'blob', url: 'blob:https://x.example/1'}).url, undefined);
});

function namer(overrides: Partial<Parameters<typeof createDownloadNamer>[0]> = {}) {
  const clock = fakeClock();
  const calls: {path: string; input: Record<string, unknown>}[] = [];
  const name = createDownloadNamer({
    extensionId: 'own',
    isEnabled: async () => true,
    ids: async () => ({accountId: 7, profileId: 'p'}),
    tabs: async () => [
      {id: 1, windowId: 1, url: 'https://shop.example/orders', title: 'Your orders'},
      {id: 2, windowId: 1, url: 'https://files.example/data.json', title: 'data.json'},
    ],
    visibleText: async () => '{"orders": []}',
    async mutate(path, input) {
      calls.push({path, input: input as Record<string, unknown>});
      return {stem: 'Order history'};
    },
    uuid: counter(),
    timer: clock.timer,
    ...overrides,
  });
  return {name, calls, clock};
}

test('a download is renamed only when its name means nothing, it is not private, and this extension did not start it', async () => {
  const {name, calls} = namer();
  assert.equal(await name({id: 1, filename: 'Order history.csv'}), undefined);
  assert.equal(await name({id: 2, filename: 'download.csv', incognito: true}), undefined);
  assert.equal(await name({id: 3, filename: 'download.csv', byExtensionId: 'own'}), undefined);
  assert.equal(calls.length, 0);
  assert.deepEqual(await name({id: 4, filename: 'download.csv', mime: 'text/csv', url: 'https://files.example/export?id=1', referrer: 'https://shop.example/orders'}), {filename: 'Order history.csv', conflictAction: 'uniquify'});
  assert.deepEqual(calls[0]!.input, {accountId: 7, profileId: 'p', requestId: '00000000-0000-4000-8000-000000000001', filename: 'download.csv', mime: 'text/csv', sourceHost: 'shop.example', pageTitle: 'Your orders', url: 'https://files.example/export'});
});

test("the excerpt is taken only from a tab showing the download itself, and only for text, JSON or XML", async () => {
  const {name, calls} = namer();
  await name({id: 1, filename: 'data.json', mime: 'application/json', url: 'https://files.example/data.json'});
  assert.equal(calls[0]!.input.excerpt, '{"orders": []}');
  await name({id: 2, filename: 'data.json', mime: 'image/png', url: 'https://files.example/data.json'});
  assert.equal(calls[1]!.input.excerpt, undefined);
});

test('switching download naming off while a proposal is pending keeps the original filename', async () => {
  let enabled = true;
  const {name} = namer({
    isEnabled: async () => enabled,
    mutate: async () => {
      enabled = false;
      return {stem: 'Order history'};
    },
  });
  assert.equal(await name({id: 1, filename: 'download.csv'}), undefined);
});

test('switched off, with no profile, or after 15 s, the browser keeps its own name; a slow proposal is cancelled', async () => {
  assert.equal(await namer({isEnabled: async () => false}).name({id: 1, filename: 'download.csv'}), undefined);
  assert.equal(await namer({ids: async () => Promise.reject(new Error('No profile'))}).name({id: 1, filename: 'download.csv'}), undefined);
  const calls: string[] = [];
  const slow = namer({
    mutate: async path => {
      calls.push(path);
      return path.endsWith('Proposal') ? new Promise(() => {}) : {};
    },
  });
  const pending = slow.name({id: 1, filename: 'download.csv'});
  await slow.clock.advance(PROPOSAL_LIMIT_MS);
  assert.equal(await pending, undefined);
  assert.deepEqual(calls, ['models.downloadNameProposal', 'models.downloadNameCancel']);
});

test('onDeterminingFilename handle takes a synchronous fast path when smart naming is off or the filename does not qualify', async () => {
  let enabled: boolean | undefined = false;
  let asyncChecks = 0;
  const {name, calls} = namer({
    isEnabled: async () => (asyncChecks++, enabled === true),
    isEnabledSync: () => enabled,
  });

  // Smart naming off: even an opaque filename finishes synchronously with 0 async checks or daemon calls.
  let suggested: unknown = 'unset';
  assert.equal(name.handle({id: 1, filename: 'download.csv'}, value => void (suggested = value)), false);
  assert.equal(suggested, undefined);
  assert.deepEqual([asyncChecks, calls.length], [0, 0]);

  // Smart naming on + ordinary filename: synchronous fast path, 0 LLM calls.
  enabled = true;
  suggested = 'unset';
  assert.equal(name.handle({id: 2, filename: 'Quarterly report.pdf'}, value => void (suggested = value)), false);
  assert.equal(suggested, undefined);
  assert.deepEqual([asyncChecks, calls.length], [0, 0]);

  // Smart naming on + opaque filename: returns true and resolves with the smart rename.
  const renamed = await new Promise<unknown>(resolve => {
    assert.equal(name.handle({id: 3, filename: 'download.csv', mime: 'text/csv', url: 'https://files.example/export'}, resolve), true);
  });
  assert.deepEqual(renamed, {filename: 'Order history.csv', conflictAction: 'uniquify'});
  assert.equal(calls.length, 1);

  // Unknown cold-wake state + opaque filename falls back to async isEnabled(); ordinary filename still fast-paths synchronously.
  enabled = undefined;
  suggested = 'unset';
  assert.equal(name.handle({id: 4, filename: 'Quarterly report.pdf'}, value => void (suggested = value)), false);
  assert.equal(suggested, undefined);
  const coldAnswer = await new Promise<unknown>(resolve => {
    assert.equal(name.handle({id: 5, filename: 'download.csv'}, resolve), true);
  });
  assert.equal(coldAnswer, undefined);
});

// ---- Translation (section 8)

function translating(answer: (message: Record<string, unknown>) => unknown) {
  const sent: Record<string, unknown>[] = [];
  const state = stateOf().slot<Translations>('translations', {});
  const translation = createTranslation({
    state,
    uuid: counter(),
    tabUrl: async () => 'https://example.com/article?x=1',
    async send(_, message) {
      sent.push(message as Record<string, unknown>);
      return answer(message as Record<string, unknown>);
    },
  });
  return {translation, sent, state};
}

test('one translation per tab: the pill is told translating, then translated', async () => {
  const {translation, sent, state} = translating(message => ({token: message.token}));
  await translation.start(5, {targetLanguage: 'fr'});
  await translation.start(5, {targetLanguage: 'de', sourceLanguage: 'en'});
  const token = '00000000-0000-4000-8000-000000000001';
  assert.deepEqual(sent, [
    {type: 'translate:page-status', targetLanguage: 'fr', status: 'translating'},
    {type: 'translate:page-start', token, targetLanguage: 'fr'},
    {type: 'translate:page-status', targetLanguage: 'fr', status: 'translated'},
    {type: 'translate:page-status', targetLanguage: 'de', sourceLanguage: 'en', status: 'translating'},
    {type: 'translate:page-start', token, targetLanguage: 'de', sourceLanguage: 'en'},
    {type: 'translate:page-status', targetLanguage: 'de', sourceLanguage: 'en', status: 'translated'},
  ]);
  assert.deepEqual(await state.read(), {5: {token, url: 'https://example.com/article?x=1'}});
});

test('a reply with another token, or with an error, is shown as the error', async () => {
  const stale = translating(() => ({token: 'someone-else'}));
  await stale.translation.start(5, {targetLanguage: 'fr'});
  assert.deepEqual(stale.sent.at(-1), {type: 'translate:page-status', targetLanguage: 'fr', status: 'error', errorMessage: STALE_REPLY});
  const failed = translating(message => ({token: message.token, errorMessage: 'Could not find text to translate on this page.'}));
  await failed.translation.start(5, {targetLanguage: 'fr'});
  assert.equal(failed.sent.at(-1)!.errorMessage, 'Could not find text to translate on this page.');
});

test('navigation clears a tab, ignoring a _reload parameter; close dismisses the page', async () => {
  const {translation, sent, state} = translating(message => ({token: message.token}));
  await translation.start(5, {targetLanguage: 'fr'});
  await translation.navigated(5, 'https://example.com/article?x=1&_reload=1731400000#top');
  assert.equal(Object.keys(await state.read()).length, 1);
  await translation.navigated(5, 'https://example.com/another');
  assert.deepEqual(await state.read(), {});
  await translation.start(5, {targetLanguage: 'fr'});
  await translation.close(5);
  assert.deepEqual(sent.at(-1), {type: 'translate:page-dismiss'});
  assert.deepEqual(await state.read(), {});
  assert.equal(pageAddress('not a url'), 'not a url');
});

test('locales are matched to the 39 languages', () => {
  assert.deepEqual(['zh-TW', 'zh_Hant_HK', 'iw', 'nb-NO', 'in', 'pt-BR', 'EN-us'].map(languageOf), ['zh-Hant', 'zh-Hant', 'he', 'no', 'id', 'pt', 'en']);
  assert.equal(languageOf('xx'), 'en');
  assert.equal(supportedLanguage('xx'), undefined);
});

// ---- Lasso (section 10)

function lassoing(body: string[] | Error, errorMarker?: string, framed = false) {
  const time = {now: 1_000, isDaemonUp: true, asked: 0, accountId: 7, hold: Promise.resolve()};
  const local = fakeBrowser().wake().chrome.storage.local;
  const posted: {path: string; body: unknown; signal: AbortSignal | undefined}[] = [];
  const lasso = createLasso({
    daemon: {
      route: async () => ({accountId: time.accountId, profileId: 'primary', browserMode: 'default'}),
      accountId: async () => time.accountId,
      query: async (path, input) => {
        time.asked++;
        const {accountId, isDaemonUp} = time;
        assert.deepEqual([path, input], ['settings.get', {accountId, key: 'lasso'}]);
        await time.hold;
        return isDaemonUp ? {textSelectionEnabled: true, hotkey: accountId === 7 ? 'Alt' : 'Shift'} : Promise.reject(new TypeError('fetch failed'));
      },
      async post(path, request, signal) {
        posted.push({path, body: request, signal});
        if (body instanceof Error) return Response.json({error: {code: 'NOT_FOUND', message: body.message}}, {status: 404});
        return new Response(new ReadableStream({start: controller => (body.forEach(chunk => controller.enqueue(new TextEncoder().encode(chunk))), controller.close())}),
          framed ? {headers: {'content-type': 'application/x-ndjson'}} : {});
      },
    },
    local,
    lease: openLease(),
    errorMarker,
    known: stateOf().slot<KnownSettings>('lasso-settings', null),
    now: () => time.now,
  });
  const port = fakePort('lasso:transform');
  lasso.transform(port);
  return {lasso, port, posted, local, time};
}

test('the Lasso settings are answered and cached for content scripts', async () => {
  const {lasso, local} = lassoing([]);
  assert.deepEqual(await lasso.accountId(), {ok: true, accountId: 7});
  assert.deepEqual(await lasso.settings(), {ok: true, accountId: 7, settings: {textSelectionEnabled: true, hotkey: 'Alt'}});
  assert.deepEqual(await local.get(settingsKey(7)), {[settingsKey(7)]: {textSelectionEnabled: true, hotkey: 'Alt'}});
});

test('page loads within a minute share one daemon call; a save in Settings is followed; the last answer serves while the daemon is down', async () => {
  const {lasso, time} = lassoing([]);
  await lasso.settings();
  await lasso.settings();
  assert.equal(time.asked, 1);
  await lasso.cacheChanged(settingsKey(7), {textSelectionEnabled: false, hotkey: 'Shift'});
  assert.deepEqual((await lasso.settings()).settings, {textSelectionEnabled: false, hotkey: 'Shift'});
  time.now += SETTINGS_FRESH_MS;
  time.isDaemonUp = false;
  assert.deepEqual((await lasso.settings()).settings, {textSelectionEnabled: false, hotkey: 'Shift'});
  assert.equal(time.asked, 2);
  const cold = lassoing([]);
  cold.time.isDaemonUp = false;
  await assert.rejects(cold.lasso.settings(), /fetch failed/);
  // A worker started while the daemon is down serves the copy kept for the last binding's account, as a tab restored at launch needs.
  await cold.local.set({[settingsKey(7)]: {lassoSelectionEnabled: true}});
  assert.deepEqual(await cold.lasso.settings(), {ok: true, accountId: 7, settings: {lassoSelectionEnabled: true}});
  await lasso.forget();
  time.accountId = 8;
  await assert.rejects(lasso.settings(), /fetch failed/, 'another profile never sees the last one\'s settings');
});

test("a read begun before a profile change answers no later ask and is not kept", async () => {
  const {lasso, time} = lassoing([]);
  const held = Promise.withResolvers<void>();
  time.hold = held.promise;
  const old = lasso.settings();
  await settle();
  await lasso.forget();
  time.accountId = 8;
  time.hold = Promise.resolve();
  assert.deepEqual(await lasso.settings(), {ok: true, accountId: 8, settings: {textSelectionEnabled: true, hotkey: 'Shift'}}, 'a tab asking after the change gets the new account');
  held.resolve();
  assert.equal((await old).accountId, 7);
  assert.deepEqual([(await lasso.settings()).accountId, time.asked], [8, 2], 'the old answer was not kept over the new one');
});

test('an ask right after a profile change, before the old answer is cleared, is not given that answer', async () => {
  const {lasso, time} = lassoing([]);
  assert.equal((await lasso.settings()).accountId, 7);
  void lasso.forget();
  time.accountId = 8;
  assert.equal((await lasso.settings()).accountId, 8);
});

test('tabs that load at once share one read, and an unchanged answer is not written again', async () => {
  const {lasso, local, time} = lassoing([]);
  const writes: unknown[] = [];
  const set = local.set.bind(local);
  local.set = async items => (writes.push(items), set(items));
  await Promise.all(Array.from({length: 30}, () => lasso.settings()));
  assert.deepEqual([time.asked, writes.length], [1, 1]);
  time.now += SETTINGS_FRESH_MS;
  await lasso.settings();
  assert.deepEqual([time.asked, writes.length], [2, 1]);
});

test('a transform is relayed as chunks, then complete', async () => {
  const {port, posted} = lassoing(['Hello', ', world']);
  port.receive({type: 'lasso:transform:start', request: {selection: {text: 'x'}, messages: []}});
  await settle();
  assert.deepEqual(posted[0]!.body, {selection: {text: 'x'}, messages: []});
  assert.deepEqual(port.posted, [{type: 'lasso:transform:chunk', chunk: 'Hello'}, {type: 'lasso:transform:chunk', chunk: ', world'}, {type: 'lasso:transform:complete'}]);
});

test('selection actions are bound to the sender tab and streamed replacements tolerate split frames', async () => {
  const {port, posted} = lassoing(['{"chunk":"Open', 'ing"}\n{"replace":true,"chunk":""}\n{"chunk":"Opened."}\n'], undefined, true);
  port.sender = {tab: {id: 12, windowId: 2}};
  port.receive({type: 'lasso:transform:start', request: {browser: {accountId: 85, windowId: 99}, messages: []}});
  await settle();
  assert.deepEqual(posted[0]!.body, {browser: {accountId: 7, profileId: 'primary', browserMode: 'default', windowId: 2, tabId: 12}, messages: []});
  assert.deepEqual(port.posted, [
    {type: 'lasso:transform:chunk', chunk: 'Opening'}, {type: 'lasso:transform:replace', chunk: ''},
    {type: 'lasso:transform:chunk', chunk: 'Opened.'}, {type: 'lasso:transform:complete'},
  ]);
});

test("a refusal, and a body that begins with the daemon's error marker, are errors; an abort is silent", async () => {
  const refused = lassoing(new Error('Account not found'));
  refused.port.receive({type: 'lasso:transform:start', request: {}});
  await settle();
  assert.deepEqual(refused.port.posted, [{type: 'lasso:transform:error', error: 'Account not found'}]);

  const marked = lassoing(['[[ERR', 'OR]]No API key', ' found'], '[[ERROR]]');
  marked.port.receive({type: 'lasso:transform:start', request: {}});
  await settle();
  assert.deepEqual(marked.port.posted, [{type: 'lasso:transform:error', error: 'No API key found'}]);

  const text = lassoing(['[[ER', 'R is how it starts'], '[[ERROR]]');
  text.port.receive({type: 'lasso:transform:start', request: {}});
  await settle();
  assert.deepEqual(text.port.posted, [{type: 'lasso:transform:chunk', chunk: '[[ERR is how it starts'}, {type: 'lasso:transform:complete'}]);

  const stopped = lassoing(['never read']);
  stopped.port.receive({type: 'lasso:transform:start', request: {}});
  stopped.port.receive({type: 'lasso:transform:abort'});
  assert.equal(stopped.posted[0]?.signal?.aborted ?? true, true);
});

// ---- The debugger relay (section 12a)

function relaying(options: {validate?: (reference: Reference) => Promise<string | undefined>; picking?: number; rebind?: (reference: Reference) => Promise<Reference | undefined>; url?: () => string;
  refuse?: (method: string, params: Record<string, unknown>) => string | undefined; loader?: () => string} = {}) {
  const sent: {tabId: number; sessionId?: string; method: string; params: unknown}[] = [];
  const emitted: Record<string, unknown>[] = [];
  const attached = new Set<number>();
  const clock = fakeClock();
  const state = stateOf().slot<RelayState>('relay', EMPTY_RELAY);
  const relay = createRelay({
    hasTab: async () => true,
    state,
    lease: openLease(),
    uuid: counter(),
    now: clock.now,
    tabOfTarget: async targetId => (targetId.startsWith('target-') ? Number(targetId.slice(7)) : undefined),
    attach: async tabId => void attached.add(tabId),
    detach: async tabId => void attached.delete(tabId),
    async send(source, method, params) {
      sent.push({...source, method, params});
      // As chrome.debugger rejects: the browser's protocol error as JSON text.
      const refusal = options.refuse?.(method, params as Record<string, unknown>);
      if (refusal) throw new Error(JSON.stringify({code: -32000, message: refusal}));
      return method === 'Aux.beginDownloads' ? {lease: 'lease-1'} : method === 'Aux.releaseDownloads' ? {released: true, status: 'released', pendingReads: 0}
        : method === 'Runtime.evaluate' ? {result: {value: 2}}
          : method === 'Page.navigate' ? {frameId: 'frame-main', loaderId: options.loader?.() ?? 'loader-1'} : undefined;
    },
    isPicking: tabId => tabId === options.picking,
    validate: options.validate,
    ...(options.rebind ? {rebind: options.rebind, tabUrl: async () => options.url?.()} : {}),
    emit: message => (emitted.push(message as Record<string, unknown>), true),
  });
  const run = (taskId: string, method: string, params: Record<string, unknown>, signal = new AbortController().signal) => relay.run(taskId, {chat: taskId}, method, params, signal)!;
  const attach = async (taskId: string, tabId: number, reference?: Reference) => ((await run(taskId, 'Aux.debuggerAttach', {targetId: `target-${tabId}`, ...(reference ? {reference} : {})})) as {sessionId: string}).sessionId;
  return {relay, run, attach, sent, emitted, attached, state, clock};
}

test('attach records the tab as the task\'s, attaches, and starts a download lease; detach frees it', async () => {
  const {run, attach, attached, sent, state, relay} = relaying();
  const sessionId = await attach('task-1', 4);
  assert.deepEqual([...attached], [4]);
  assert.equal((await state.read()).attachments[sessionId]!.downloadLease, 'lease-1');
  assert.equal(await relay.holds(4), true);
  assert.deepEqual(await run('task-1', 'Aux.debuggerDetach', {sessionId}), {});
  assert.deepEqual([...attached], []);
  assert.deepEqual(sent.map(command => command.method), ['Aux.beginDownloads', 'Aux.releaseDownloads']);
  assert.deepEqual(sent[1], {tabId: 4, method: 'Aux.releaseDownloads', params: {lease: 'lease-1', targetId: 'target-4'}});
  assert.deepEqual(await state.read(), EMPTY_RELAY);
});

test('attach is refused for a tab another chat holds, one being picked in, and past 128 attachments', async () => {
  const {attach, state} = relaying({picking: 9});
  await attach('task-1', 4);
  await assert.rejects(attach('task-2', 4), {message: REFUSALS.held});
  await assert.rejects(attach('task-1', 9), {message: REFUSALS.picking});
  for (let tabId = 100; tabId < 100 + MAX_ATTACHMENTS - 1; tabId++) await attach('task-1', tabId);
  await assert.rejects(attach('task-1', 500), {message: REFUSALS.bound});
  assert.equal(Object.keys((await state.read()).attachments).length, MAX_ATTACHMENTS);
});

test('a failed attach leaves no record', async () => {
  const world = relaying();
  const failing = createRelay({
    hasTab: async () => true,
    state: world.state,
    lease: openLease(),
    uuid: counter(),
    now: () => 0,
    tabOfTarget: async () => 4,
    attach: async () => Promise.reject(new Error('Cannot attach to this target.')),
    detach: async () => {},
    send: async () => undefined,
    isPicking: () => false,
    validate: undefined,
    emit: () => true,
  });
  await assert.rejects(failing.run('task-1', {}, 'Aux.debuggerAttach', {targetId: 'target-4'}, new AbortController().signal)!, {message: 'Cannot attach to this target.'});
  assert.deepEqual(await world.state.read(), EMPTY_RELAY);
});

test('a native navigation rejection is marked as a lost reply only after dispatch', async () => {
  const {run, attach, sent} = relaying({refuse: method => method === 'Page.navigate' ? 'Debugger detached' : undefined});
  const sessionId = await attach('task-1', 4);
  const navigate = (url: string) => run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.navigate', params: {url}});
  await assert.rejects(navigate('file:///fixture'), (error: Error & {code?: string}) => error.code === undefined);
  assert.equal(sent.filter(call => call.method === 'Page.navigate').length, 0);
  await assert.rejects(navigate('https://example.test/fixture'), {code: 'AUX_NAVIGATION_REPLY_LOST'});
  assert.equal(sent.filter(call => call.method === 'Page.navigate').length, 1);
});

test('dispatch carries only allowed methods, to the task\'s own session', async () => {
  const {run, attach, sent, relay, clock} = relaying();
  const sessionId = await attach('task-1', 4);
  const dispatch = (method: string, params?: unknown, session = sessionId, task = 'task-1') => run(task, 'Aux.debuggerDispatch', {sessionId: session, method, ...(params === undefined ? {} : {params})});
  assert.deepEqual(await dispatch('Runtime.evaluate', {expression: '1 + 1'}), {result: {value: 2}});
  assert.deepEqual(await dispatch('Page.enable'), {});
  await assert.rejects(dispatch('Browser.close'), {message: 'Browser task method is unavailable: Browser.close'});
  await dispatch('Network.getResponseBody', {requestId: 'r1'});
  assert.deepEqual(sent.at(-1), {tabId: 4, method: 'Network.getResponseBody', params: {requestId: 'r1'}});
  await assert.rejects(dispatch('Network.getResponseBody', {requestId: 'r1'}, sessionId, 'task-2'), {message: REFUSALS.session});
  // The REPL profiler's captures: its trace, CPU profile and heap snapshot.
  for (const method of ['Tracing.start', 'Tracing.end', 'IO.read', 'IO.close', 'Profiler.start', 'Profiler.stop', 'HeapProfiler.takeHeapSnapshot']) assert.deepEqual(await dispatch(method), {});
  assert.deepEqual(await dispatch('Page.handleJavaScriptDialog', {accept: false}), {});
  // browser dev tools & preview error capture (Runtime/Log console capture, Fetch mock fulfill, Network throttle, Emulation).
  for (const method of ['Runtime.enable', 'Log.enable', 'Fetch.fulfillRequest', 'Network.emulateNetworkConditions', 'Emulation.setDeviceMetricsOverride']) assert.deepEqual(await dispatch(method), {});
  // What nothing of the daemon's sends is not carried: a page's lifecycle, closing it, or unapproved DOM/AX/Runtime methods.
  // A page's cookies are read only through Aux.fetchCookies's rules, never by a dispatch (N5).
  for (const method of ['Network.getCookies', 'Page.close', 'Page.setWebLifecycleState', 'Runtime.setAsyncCallStackDepth', 'DOM.querySelector', 'Accessibility.getFullAXTree',
    'HeapProfiler.getObjectByHeapObjectId', 'Profiler.takePreciseCoverage', 'IO.resolveBlob'])
    await assert.rejects(dispatch(method), {message: `Browser task method is unavailable: ${method}`});
  await assert.rejects(dispatch('Page.enable', 'not an object'), {message: 'params must be an object.'});
  await assert.rejects(dispatch('Page.enable', {}, 'unknown-session'), {message: REFUSALS.session});
  await assert.rejects(dispatch('Page.enable', {}, sessionId, 'task-2'), {message: REFUSALS.session});
  await assert.rejects(dispatch('Page.navigate', {url: 'file:///etc/passwd'}), {message: REFUSALS.pages});
  await assert.rejects(dispatch('Page.navigate', {url: 'chrome://settings'}), {message: REFUSALS.pages});
  await dispatch('Page.navigate', {url: 'about:blank'});
  await dispatch('Page.navigate', {url: 'https://example.com/'});
  await dispatch('Fetch.continueRequest', {requestId: 'r1', url: 'https://evil.example/', headers: []});
  await dispatch('Fetch.failRequest', {requestId: 'r2', errorReason: 'Aborted', extra: true});
  assert.deepEqual(sent.slice(-2).map(command => command.params), [{requestId: 'r1'}, {requestId: 'r2', errorReason: 'Aborted'}]);

  assert.equal(relay.lastAgentActionAt(4), undefined);
  await clock.advance(50);
  await dispatch('Input.dispatchMouseEvent', {type: 'mouseMoved', x: 1, y: 1});
  assert.equal(relay.lastAgentActionAt(4), undefined);
  await dispatch('Input.dispatchMouseEvent', {type: 'mousePressed', x: 1, y: 1});
  assert.equal(relay.lastAgentActionAt(4), clock.now());
  // Accepting a dialog is the agent's action too: it may navigate the tab long after the press that opened it.
  await clock.advance(20_000);
  await dispatch('Page.handleJavaScriptDialog', {accept: true});
  assert.equal(relay.lastAgentActionAt(4), clock.now());
});

test('events: only the task\'s, only the listed domains; frames are kept, other children let go', async () => {
  const {run, attach, sent, emitted, relay} = relaying();
  const sessionId = await attach('task-1', 4);
  relay.onEvent({tabId: 4}, 'Page.frameNavigated', {frame: {id: 'f'}});
  relay.onEvent({tabId: 4}, 'Overlay.inspectNodeRequested', {});
  relay.onEvent({tabId: 99}, 'Page.frameNavigated', {});
  relay.onEvent({tabId: 4}, 'Target.attachedToTarget', {sessionId: 'frame-1', targetInfo: {type: 'iframe'}});
  relay.onEvent({tabId: 4}, 'Target.attachedToTarget', {sessionId: 'worker-1', targetInfo: {type: 'service_worker'}});
  relay.onEvent({tabId: 4, sessionId: 'frame-1'}, 'Runtime.consoleAPICalled', {type: 'log'});
  relay.onEvent({tabId: 4, sessionId: 'worker-1'}, 'Runtime.consoleAPICalled', {type: 'log'});
  await settle();
  assert.deepEqual(
    emitted.map(message => [message.method, message.taskId, (message.event as {sessionId: string; method: string}).sessionId, (message.event as {method: string}).method]),
    [
      ['aux.browserActionEvent', 'task-1', sessionId, 'Page.frameNavigated'],
      ['aux.browserActionEvent', 'task-1', sessionId, 'Target.attachedToTarget'],
      ['aux.browserActionEvent', 'task-1', 'frame-1', 'Runtime.consoleAPICalled'],
    ],
  );
  assert.deepEqual(emitted[0]!.context, {chat: 'task-1'});
  assert.deepEqual(sent.find(command => command.method === 'Target.detachFromTarget')?.params, {sessionId: 'worker-1'});

  // The kept frame is a session the task may address, and detach.
  await run('task-1', 'Aux.debuggerDispatch', {sessionId: 'frame-1', method: 'Page.enable'});
  assert.deepEqual(sent.at(-1), {tabId: 4, sessionId: 'frame-1', method: 'Page.enable', params: {}});
  await run('task-1', 'Aux.debuggerDetach', {sessionId: 'frame-1'});
  assert.deepEqual(sent.at(-1), {tabId: 4, method: 'Target.detachFromTarget', params: {sessionId: 'frame-1'}});
});

test('a request paused for a session that did not turn Fetch on is continued and not passed on', async () => {
  const {run, attach, sent, emitted, relay} = relaying();
  const sessionId = await attach('task-1', 4);
  relay.onEvent({tabId: 4}, 'Fetch.requestPaused', {requestId: 'r1'});
  await settle();
  assert.equal(emitted.length, 0);
  assert.deepEqual(sent.at(-1), {tabId: 4, method: 'Fetch.continueRequest', params: {requestId: 'r1'}});
  await run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Fetch.enable', params: {}});
  relay.onEvent({tabId: 4}, 'Fetch.requestPaused', {requestId: 'r2'});
  await settle();
  assert.equal((emitted[0]!.event as {method: string}).method, 'Fetch.requestPaused');
});

test('a completed debugger detach drops the attachment; a cancelled step and a lost bridge close the task', async () => {
  const {run, attach, attached, relay, state} = relaying();
  const gone = await attach('task-1', 4);
  await run('task-1', 'Aux.debuggerDetach', {sessionId: gone});
  await relay.onDetach({tabId: 4});
  assert.deepEqual(await state.read(), EMPTY_RELAY);

  const sessionId = await attach('task-1', 5);
  await attach('task-1', 6);
  const controller = new AbortController();
  const step = run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.enable'}, controller.signal);
  controller.abort();
  await assert.rejects(step, /closing/);
  await settle();
  assert.deepEqual([...attached].filter(tabId => tabId !== 4), [], 'the whole task is closed');

  await attach('task-2', 7);
  await relay.closeAll();
  assert.deepEqual(await state.read(), EMPTY_RELAY);
});

test('a tab the person chose: refused where it cannot be checked; checked around each command, which carries its capability; never closed; a change lets go that tab alone', async () => {
  const reference = {targetId: 'target-4', url: 'https://example.com/4', documentCapability: 'cap-1'};
  await assert.rejects(relaying().attach('task-1', 4, reference), /cannot check a selected tab/);
  await assert.rejects(relaying({validate: async () => undefined}).attach('task-1', 4, {...reference, documentCapability: 'x'.repeat(65)}), {message: REFUSALS.capability});

  let error: string | undefined;
  let checks = 0;
  const {run, attach, attached, sent, emitted, state} = relaying({validate: async () => (checks++, error)});
  const sessionId = await attach('task-1', 4, reference);
  const own = await attach('task-1', 5);
  checks = 0;
  await run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.enable'});
  assert.equal(checks, 2, 'before and after the command');
  assert.deepEqual(sent.at(-1)!.params, {__auxDocumentCapability: 'cap-1'});
  await assert.rejects(run('task-1', 'Aux.debuggerDispatch', {sessionId: own, method: 'Page.enable', params: {__auxDocumentCapability: 'cap-1'}}), {message: REFUSALS.ownCapability});
  error = 'The selected tab was closed.';
  await assert.rejects(run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.enable'}), {message: new ReferenceLost('The selected tab was closed.').message});
  assert.match(new ReferenceLost('The selected tab was closed.').message, /attachActiveBrowserTab\(\).*attach it again.*openTab\(url\).*The selected tab was closed\./);
  assert.deepEqual([...attached], [5], 'the task\'s own tab stays attached');
  assert.deepEqual(emitted.at(-1)!.event, {method: 'Target.detachedFromTarget', params: {sessionId, targetId: 'target-4'}, sessionId}, 'the daemon\'s page for the tab is retired');
  assert.equal(sent.filter(command => command.method === 'Aux.releaseDownloads' && command.tabId === 4).length, 1, 'its download lease goes with it');
  // The refused reference is never used again: its session is gone, and nothing more is sent to its tab.
  const toTab = sent.length;
  await assert.rejects(run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.enable'}), {message: REFUSALS.session});
  assert.equal(sent.length, toTab);
  // The rest of the task goes on: its own tab, and attaching another.
  assert.deepEqual(await run('task-1', 'Aux.debuggerDispatch', {sessionId: own, method: 'Runtime.evaluate', params: {expression: '1 + 1'}}), {result: {value: 2}});
  await attach('task-1', 6);
  assert.deepEqual([...attached], [5, 6]);
  assert.equal((await state.read()).closingTasks, undefined, 'the task is not closing');
});

test('a chosen tab whose reference the browser refuses at attach is not attached, and the task goes on', async () => {
  const reference = {targetId: 'target-4', url: 'https://example.com/4', documentCapability: 'cap-1'};
  const {attach, attached, state} = relaying({validate: async asked => (asked.documentCapability === 'cap-1' ? 'A referenced tab changed. Remove or select it again; your draft is preserved.' : undefined)});
  await assert.rejects(attach('task-1', 4, reference), (failure: Error) => failure instanceof ReferenceLost && /did not run on it/.test(failure.message));
  assert.deepEqual([...attached], []);
  assert.deepEqual(await state.read(), EMPTY_RELAY, 'no record, and no closing fence');
  // The same tab by a fresh reference (the person attaching it again, or its capture as the front tab), and another tab.
  await attach('task-1', 4, {...reference, documentCapability: 'cap-2'});
  await attach('task-1', 5);
  assert.deepEqual([...attached], [4, 5]);
});

test("a chosen tab the agent itself just navigated is rebound through a slow sign-in, and the daemon is told; once it settled it is plain validation", async () => {
  const reference = {targetId: 'target-4', url: 'https://example.com/4', documentCapability: 'cap-1'};
  let url = reference.url;
  // As the browser answers: a reference holds while its tab still shows the document it names.
  const {run, attach, emitted, sent, clock} = relaying({validate: async asked => (asked.url === url ? undefined : REFUSALS.reference), url: () => url, rebind: async asked => ({...asked, documentCapability: 'cap-2'})});
  const sessionId = await attach('task-1', 4, reference);
  await run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Input.dispatchMouseEvent', params: {type: 'mousePressed'}});
  url = 'https://example.com/next';
  await run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.enable'});
  assert.deepEqual(emitted.at(-1)!.event, {sessionId, method: 'Aux.tabReferenceRebound', params: {targetId: 'target-4', url, documentCapability: 'cap-2'}});
  assert.deepEqual(sent.at(-1)!.params, {__auxDocumentCapability: 'cap-2'});
  // A slow sign-in: the next hop lands 30 s after the click, and the reference still follows it.
  await clock.advance(30_000);
  url = 'https://idp.example/sso?step=2';
  await run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.enable'});
  assert.equal((emitted.at(-1)!.event as {params: {url: string}}).params.url, url);
  // The person's own move later (a click, a redirect, a reload) is followed too: they attached the tab, not a document.
  url = 'https://elsewhere.example/page';
  await run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.enable'});
  assert.equal((emitted.at(-1)!.event as {params: {url: string}}).params.url, url);
});

test('a chosen tab the person navigated before the agent read it is rebound, not dropped; one the browser will not rebind is let go alone', async () => {
  const reference = {targetId: 'target-4', url: 'https://x.example/home', documentCapability: 'cap-1'};
  let url = 'https://x.example/status/1', rebinds = true;
  const {run, attach, emitted, sent} = relaying({validate: async asked => (asked.url === url ? undefined : REFUSALS.reference), url: () => url,
    rebind: async asked => (rebinds ? {...asked, documentCapability: 'cap-2'} : undefined)});
  const sessionId = await attach('task-1', 4, reference);
  assert.deepEqual(emitted.at(-1)!.event, {sessionId, method: 'Aux.tabReferenceRebound', params: {targetId: 'target-4', url, documentCapability: 'cap-2'}});
  await run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.enable'});
  assert.deepEqual(sent.at(-1)!.params, {__auxDocumentCapability: 'cap-2'});
  // The tab closed or left this profile: the browser refuses, and only that tab is let go; the task goes on.
  const own = await attach('task-1', 5);
  url = 'https://x.example/status/2';
  rebinds = false;
  const before = sent.length;
  await assert.rejects(run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.reload'}), {message: new ReferenceLost(REFUSALS.reference).message});
  assert.equal(sent.slice(before).some(command => command.method === 'Page.reload'), false, 'the refused reference carried nothing');
  assert.deepEqual(await run('task-1', 'Aux.debuggerDispatch', {sessionId: own, method: 'Page.enable'}), {});
});

test('a chosen tab whose reference fails on an event is let go alone, and the event is not passed on', async () => {
  const reference = {targetId: 'target-4', url: 'https://example.com/4', documentCapability: 'cap-1'};
  let error: string | undefined;
  const {relay, attach, attached, emitted} = relaying({validate: async () => error});
  const sessionId = await attach('task-1', 4, reference);
  await attach('task-1', 5);
  error = 'The selected tab was closed.';
  relay.onEvent({tabId: 4}, 'Page.frameNavigated', {frame: {id: 'f'}});
  await settle();
  assert.equal(emitted.some(message => (message.event as {method: string}).method === 'Page.frameNavigated'), false);
  assert.deepEqual(emitted.at(-1)!.event, {method: 'Target.detachedFromTarget', params: {sessionId, targetId: 'target-4'}, sessionId});
  assert.deepEqual([...attached], [5]);
});

test('a redirect that commits 3 to 15 s after the agent\'s click is still followed, as in 709', async () => {
  const reference = {targetId: 'target-4', url: 'https://example.com/4', documentCapability: 'cap-1'};
  let url = reference.url;
  const {run, attach, emitted, clock} = relaying({validate: async asked => (asked.url === url ? undefined : REFUSALS.reference), url: () => url, rebind: async asked => ({...asked, documentCapability: 'cap-2'})});
  const sessionId = await attach('task-1', 4, reference);
  await run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Input.dispatchMouseEvent', params: {type: 'mousePressed'}});
  // A slow POST: the tab is still where it was bound 5 s after the click, and moves at 10 s.
  await clock.advance(5_000);
  await run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.enable'});
  await clock.advance(5_000);
  url = 'https://example.com/done';
  await run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.enable'});
  assert.equal((emitted.at(-1)!.event as {params: {url: string}}).params.url, url);
});

test('the agent\'s own navigation of a chosen tab is followed like its click', async () => {
  const reference = {targetId: 'target-4', url: 'https://example.com/4', documentCapability: 'cap-1'};
  let url = reference.url, valid = true;
  // The browser holds the rebound reference; the first one no longer matches its tab's document.
  const {run, attach, emitted} = relaying({validate: async reference => (valid || reference.documentCapability === 'cap-2' ? undefined : REFUSALS.reference), url: () => url,
    rebind: async asked => ({...asked, documentCapability: 'cap-2'})});
  const sessionId = await attach('task-1', 4, reference);
  await run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.navigate', params: {url: 'https://example.com/report'}});
  url = 'https://example.com/report';
  valid = false;
  await run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.enable'});
  assert.equal((emitted.at(-1)!.event as {params: {url: string}}).params.url, url);
});

test('a read the browser refused because the chosen tab moved goes again on the new document; anything else is never sent to a page the agent has not seen, and says so by code', async () => {
  const reference = {targetId: 'target-4', url: 'https://x.example/i/chat', documentCapability: 'cap-1'};
  // The race: the check before the command still sees the old document (`shown`); the tab moves as the command goes, and
  // the browser refuses the next command carrying a capability, once, with `refusal`.
  let url = reference.url, shown = url, refusal: string | undefined;
  const {run, attach, emitted, sent} = relaying({validate: async asked => (asked.url === shown ? undefined : REFUSALS.reference), url: () => url,
    rebind: async asked => ({...asked, documentCapability: 'cap-2'}),
    refuse: (_method, params) => {
      const said = params.__auxDocumentCapability ? refusal : undefined;
      if (said) [shown, refusal] = [url, undefined];
      return said;
    }});
  const sessionId = await attach('task-1', 4, reference);
  // A read refused before it ran: the reference follows the tab, the read goes again, and its answer comes back.
  url = 'https://x.example/i/chat/requests';
  refusal = 'Referenced tab document changed; select it again.';
  let before = sent.length;
  await run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'DOM.getDocument', params: {depth: 1}});
  assert.deepEqual(sent.slice(before).map(command => (command.params as Record<string, unknown>).__auxDocumentCapability), ['cap-1', 'cap-2']);
  assert.equal((emitted.at(-1)!.event as {method: string}).method, 'Aux.tabReferenceRebound');
  // A script or an input refused before it ran is not sent again: it never reached the page it was meant for, and the
  // page the tab shows now is one the agent has not looked at. It comes back coded, with where the tab is now.
  for (const [method, params] of [['Runtime.evaluate', {expression: 'document.forms[0].submit()'}], ['Input.dispatchMouseEvent', {type: 'mousePressed', x: 10, y: 10}]] as const) {
    url = `https://x.example/i/chat/${method}`;
    refusal = 'Referenced tab document changed; select it again.';
    before = sent.length;
    const refused = await run('task-1', 'Aux.debuggerDispatch', {sessionId, method, params}).then(() => undefined, (error: unknown) => error);
    assert.ok(refused instanceof PageMoved, String(refused));
    assert.equal(refused.code, 'AUX_PAGE_MOVED_BEFORE_DISPATCH');
    assert.deepEqual(refused.data, {method, url});
    assert.equal(refused.message, `The page changed to ${url} before ${method} ran; nothing was done. Read the page as it is now, then go on.`);
    assert.equal(sent.slice(before).filter(command => command.method === method).length, 1, `${method} is sent once`);
  }
  // Refused after it ran: a read goes again; an action is not repeated, and the agent is told where the page went.
  const moved = {targetId: 'target-4', url: 'https://x.example/i/chat/requests', documentCapability: 'cap-1'};
  const second = await attach('task-2', 5, {...moved, targetId: 'target-5'});
  refusal = 'Referenced tab document changed while the command ran; select it again.';
  url = 'https://x.example/i/chat/requests/1';
  await assert.rejects(run('task-2', 'Aux.debuggerDispatch', {sessionId: second, method: 'Runtime.evaluate', params: {expression: 'click()'}}),
    {code: 'AUX_PAGE_MOVED_AFTER_DISPATCH', data: {method: 'Runtime.evaluate', url: 'https://x.example/i/chat/requests/1'},
      message: 'The page moved to https://x.example/i/chat/requests/1 while Runtime.evaluate ran (often that call\'s own doing, such as a click it made), so its result could not be read back; what it did may have taken effect. Read the page as it is now before repeating it.'});
  // A refusal in other words (a URL that happens to read like one included) is the browser's error as it is, never a move.
  refusal = 'Not a refusal: https://x.example/ ran away';
  await assert.rejects(run('task-2', 'Aux.debuggerDispatch', {sessionId: second, method: 'Runtime.evaluate', params: {expression: '1'}}),
    (error: unknown) => !(error instanceof PageMoved));
});

/** A chosen tab as the browser holds it (devtools_session.cc, aux_tab_reference_context.cc): a capability is current while
 * the tab shows the document it was minted for, and a rebind mints one for the document shown now. A command the browser
 * answers itself (Page.navigate, Page.reload, Input.*) that moves the tab gets its real answer; a command its renderer
 * answers (a script) whose document a navigation replaced is refused after it ran. `moves` says which command moves the
 * tab, and where: to another document (a navigation, in this process or another: the session follows the tab either way),
 * or within the same one (`sameDocument`, a SPA's pushState). `hops` moves it on its own (a redirect hop, the person) just
 * as the command is sent, after the relay's check. */
const BROWSER_ANSWERS = /^(?:Page\.(?:navigate|reload)|Input\.)/;
function chosenTab(start: string) {
  let document = 1, url = start, minted = 1;
  const hop = (to: string) => { url = to; document++; };
  const documents = new Map([['cap-1', 1]]), moves = new Map<string, {to: string; sameDocument?: boolean}>(), hops = new Map<string, string>();
  const relay = relaying({
    validate: async reference => (documents.get(reference.documentCapability) === document ? undefined : REFUSALS.reference),
    url: () => url,
    loader: () => `loader-${document}`,
    rebind: async reference => {
      const documentCapability = `cap-${++minted}`;
      documents.set(documentCapability, document);
      return {...reference, url, documentCapability};
    },
    refuse: (method, params) => {
      const capability = params.__auxDocumentCapability as string | undefined, hopping = hops.get(method);
      if (hopping !== undefined) {
        hops.delete(method);
        hop(hopping);
      }
      if (capability && documents.get(capability) !== document) return 'Referenced tab document changed; select it again.';
      const move = moves.get(method);
      if (!move) return undefined;
      moves.delete(method);
      url = move.to;
      if (move.sameDocument) return undefined;
      document++;
      return BROWSER_ANSWERS.test(method) ? undefined : 'Referenced tab document changed while the command ran; select it again.';
    },
  });
  return {...relay, moves, hops, reference: {targetId: 'target-4', url: start, documentCapability: 'cap-1'}};
}
const rebounds = (emitted: Record<string, unknown>[]) => emitted.map(message => message.event as {method: string; params: Record<string, unknown>}).filter(event => event.method === 'Aux.tabReferenceRebound');

test('the agent\'s own navigation of a chosen tab to another site answers with the document it landed on, a 404 page included', async () => {
  const tab = chosenTab('https://github.com/');
  const sessionId = await tab.attach('task-1', 4, tab.reference);
  // Another origin: a new renderer process, and the debugger's session follows the tab into it.
  tab.moves.set('Page.navigate', {to: 'https://github.com/settings/public-profile'});
  assert.deepEqual(await tab.run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.navigate', params: {url: 'https://github.com/settings/public-profile'}}),
    {frameId: 'frame-main', loaderId: 'loader-2'});
  // The reference follows the tab to the document it landed on, and the daemon is told (the move's own events came
  // through the browser's session as they happened).
  assert.deepEqual(rebounds(tab.emitted).at(-1)!.params, {targetId: 'target-4', url: 'https://github.com/settings/public-profile', documentCapability: 'cap-2'});
  // The person clicks on: an iframe of the page it lands on is attached as it loads, and taken at once, the move followed first.
  tab.hops.set('Page.enable', 'https://github.com/octocat?tab=stars');
  assert.deepEqual(await tab.run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.enable'}), {});
  tab.relay.onEvent({tabId: 4}, 'Target.attachedToTarget', {sessionId: 'frame-ad', targetInfo: {type: 'iframe'}});
  await settle();
  const passed = tab.emitted.map(message => (message.event as {method: string}).method);
  assert.deepEqual(passed.slice(-2), ['Aux.tabReferenceRebound', 'Target.attachedToTarget']);
  assert.deepEqual((await tab.state.read()).attachments[sessionId]!.children, ['frame-ad']);
  tab.moves.set('Page.navigate', {to: 'https://github.com/octocat'});
  assert.deepEqual(await tab.run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.navigate', params: {url: 'https://github.com/octocat'}}),
    {frameId: 'frame-main', loaderId: 'loader-4'});
  assert.equal(rebounds(tab.emitted).length, 3);
});

test('a same-origin navigation and a reload of a chosen tab complete on the document they landed on; a navigation the tab moved away before is not sent again', async () => {
  const tab = chosenTab('https://shop.example/');
  const sessionId = await tab.attach('task-1', 4, tab.reference);
  tab.moves.set('Page.navigate', {to: 'https://shop.example/cart'});
  assert.deepEqual(await tab.run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.navigate', params: {url: 'https://shop.example/cart'}}), {frameId: 'frame-main', loaderId: 'loader-2'});
  tab.moves.set('Page.reload', {to: 'https://shop.example/cart'});
  assert.deepEqual(await tab.run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.reload'}), {});
  // The tab moves on its own (a redirect hop, the person's click) just as the agent's navigation goes: the browser refuses
  // it before it ran, and it is not sent again on a page the agent has not seen. The reference follows the tab, and the
  // agent is told where it is.
  tab.hops.set('Page.navigate', 'https://shop.example/login?next=/orders');
  const before = tab.sent.length;
  await assert.rejects(tab.run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.navigate', params: {url: 'https://shop.example/orders'}}),
    {code: 'AUX_PAGE_MOVED_BEFORE_DISPATCH', data: {method: 'Page.navigate', url: 'https://shop.example/login?next=/orders'}});
  assert.equal(tab.sent.slice(before).filter(command => command.method === 'Page.navigate').length, 1, 'refused before it ran, and not sent again');
  assert.equal(rebounds(tab.emitted).at(-1)!.params.url, 'https://shop.example/login?next=/orders');
  // The agent, having read where it is, goes on: the navigation now runs on the document it saw.
  tab.moves.set('Page.navigate', {to: 'https://idp.example/sso?step=2'});
  assert.deepEqual(await tab.run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.navigate', params: {url: 'https://shop.example/orders'}}), {frameId: 'frame-main', loaderId: 'loader-5'});
});

test('a press on a link that moves a chosen tab, or Enter in its form, answers as pressed; a SPA\'s pushState keeps the reference', async () => {
  const tab = chosenTab('https://github.com/');
  const sessionId = await tab.attach('task-1', 4, tab.reference);
  await tab.run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Input.dispatchMouseEvent', params: {type: 'mousePressed'}});
  tab.moves.set('Input.dispatchMouseEvent', {to: 'https://github.com/octocat'});
  assert.deepEqual(await tab.run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Input.dispatchMouseEvent', params: {type: 'mouseReleased'}}), {});
  assert.equal(rebounds(tab.emitted).at(-1)!.params.url, 'https://github.com/octocat');
  tab.moves.set('Input.dispatchKeyEvent', {to: 'https://github.com/search?q=aux'});
  assert.deepEqual(await tab.run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Input.dispatchKeyEvent', params: {type: 'keyDown', key: 'Enter'}}), {});
  // Turbo's pushState: the same document at a new address, so the browser keeps the capability and nothing is rebound.
  const rebound = rebounds(tab.emitted).length;
  tab.moves.set('Input.dispatchMouseEvent', {to: 'https://github.com/octocat?tab=repositories', sameDocument: true});
  assert.deepEqual(await tab.run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Input.dispatchMouseEvent', params: {type: 'mouseReleased'}}), {});
  assert.equal(rebounds(tab.emitted).length, rebound);
  assert.equal((tab.sent.at(-1)!.params as Record<string, unknown>).__auxDocumentCapability, 'cap-3');
});

test('a script a navigation interrupted is told where the page went, as information; it is not repeated', async () => {
  const tab = chosenTab('https://github.com/');
  const sessionId = await tab.attach('task-1', 4, tab.reference);
  tab.moves.set('Runtime.evaluate', {to: 'https://github.com/login'});
  const before = tab.sent.length;
  await assert.rejects(tab.run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Runtime.evaluate', params: {expression: 'document.querySelector("input").value = "x"'}}),
    {code: 'AUX_PAGE_MOVED_AFTER_DISPATCH', message: /^The page moved to https:\/\/github\.com\/login while Runtime\.evaluate ran \(often that call's own doing.*Read the page as it is now before repeating it\.$/});
  assert.equal(tab.sent.slice(before).filter(command => command.method === 'Runtime.evaluate').length, 1);
  // The tab is still the task's, at its new document: the next call simply works.
  assert.deepEqual(await tab.run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Runtime.evaluate', params: {expression: '1+1'}}), {result: {value: 2}});
});

test('multi-hop redirects on SAFE_AGAIN reads (Page.getFrameTree, Page.createIsolatedWorld) and concurrent rebinds follow cleanly without PageMoved or ReferenceLost', async () => {
  // 1) Multi-hop redirect chain (3 consecutive REFUSED_BEFORE hops during Page.getFrameTree, plus Page.createIsolatedWorld).
  const hops = ['https://dash.cloudflare.com/login', 'https://dash.cloudflare.com/acct/home', 'https://dash.cloudflare.com/acct/monetize/monetization-gateway'];
  let hopIndex = 0, minted = 1, activeCap = 'cap-1', currentUrl = 'https://dash.cloudflare.com/';
  let rebinds = 0;
  const {run, attach, sent} = relaying({
    validate: async asked => (asked.documentCapability === activeCap && asked.url === currentUrl ? undefined : REFUSALS.reference),
    url: () => currentUrl,
    rebind: async asked => {
      rebinds++;
      // Simulate Chromium erasing the previous capability on rebind: a duplicate concurrent rebind with an old cap fails!
      if (asked.documentCapability !== activeCap) return undefined;
      activeCap = `cap-${++minted}`;
      return {...asked, url: currentUrl, documentCapability: activeCap};
    },
    refuse: (method, params) => {
      if ((method === 'Page.getFrameTree' || method === 'Page.createIsolatedWorld') && hopIndex < hops.length) {
        currentUrl = hops[hopIndex++]!;
        return 'Referenced tab document changed; select it again.';
      }
      return params.__auxDocumentCapability === activeCap ? undefined : 'Referenced tab document changed; select it again.';
    },
  });
  const sessionId = await attach('task-1', 4, {targetId: 'target-4', url: currentUrl, documentCapability: activeCap});
  const before = sent.length;
  await run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.getFrameTree', params: {}});
  assert.equal(hopIndex, 3, 'followed all 3 redirect hops without throwing PageMoved');
  assert.equal(rebinds, 3);
  assert.equal((sent.at(-1)!.params as Record<string, unknown>).__auxDocumentCapability, 'cap-4');
  assert.equal(sent.slice(before).filter(c => c.method === 'Page.getFrameTree').length, 4);

  // Page.createIsolatedWorld is in SAFE_AGAIN and also follows a document hop cleanly.
  hops.push('https://dash.cloudflare.com/acct/analytics');
  await run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.createIsolatedWorld', params: {frameId: 'F1', worldName: 'aux-page-script'}});
  assert.equal(hopIndex, 4);
  assert.equal((sent.at(-1)!.params as Record<string, unknown>).__auxDocumentCapability, 'cap-5');

  // 2) Concurrent commands hitting stale cap-5 coalesce into ONE rebind instead of double-rebinding and throwing ReferenceLost.
  const rebindsBefore = rebinds;
  currentUrl = 'https://dash.cloudflare.com/acct/analytics/traffic';
  const [a, b] = await Promise.all([
    run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.enable', params: {}}),
    run('task-1', 'Aux.debuggerDispatch', {sessionId, method: 'Page.getFrameTree', params: {}}),
  ]);
  assert.ok(a && b);
  assert.equal(rebinds - rebindsBefore, 1, 'concurrent checkReference coalesced into a single rebind');
});

// ---- Housekeeping (sections 5 and 14)

test('history clean-up deletes the extension\'s own pages, daily and after 30 visits of one address in a minute', async () => {
  const clock = fakeClock();
  const origin = 'chrome-extension://abc/';
  const urls = [`${origin}main.html#/a`, 'https://example.com/?q=chrome-extension://abc/', `${origin}newtab.html`];
  const cleanup = createHistoryCleanup({extensionOrigin: origin, search: async () => urls.map(url => ({url})), deleteUrl: async ({url}) => void urls.splice(urls.indexOf(url), 1), lease: openLease(), now: clock.now});
  assert.equal(await cleanup.clean(), 2);
  assert.deepEqual(urls, ['https://example.com/?q=chrome-extension://abc/']);

  urls.push(`${origin}main.html`);
  const results: (number | undefined)[] = [];
  for (let visit = 0; visit < BURST.visits; visit++) results.push(await cleanup.visited(`${origin}main.html`));
  assert.deepEqual([results.slice(0, -1).every(result => result === undefined), results.at(-1)], [true, 1]);
  for (let visit = 0; visit < BURST.visits; visit++) assert.equal(await cleanup.visited(`${origin}main.html`), undefined, 'at most once per 5 minutes for that address');
  assert.equal(await cleanup.visited('https://example.com/'), undefined);
  await clock.advance(BURST.restMs + 1);
  for (let visit = 0; visit < BURST.visits - 1; visit++) await cleanup.visited(`${origin}main.html`);
  assert.equal(await cleanup.visited(`${origin}main.html`), 0);
});

test('profile metadata is synced at most once a week for a signed-in cloud account, and forgotten otherwise', async () => {
  const clock = fakeClock();
  const local = fakeBrowser().wake().chrome.storage.local;
  let account: Record<string, unknown> = {id: 7, mode: 'cloud', authStatus: 'active', userId: 'u1'};
  const synced: unknown[] = [];
  const sync = () => syncProfileMetadata({ids: async () => ({accountId: 7, profileId: 'p'}), query: async () => account, mutate: async (_, input) => void synced.push(input), local, lease: openLease(), now: clock.now});
  assert.equal(await sync(), 'synced');
  assert.equal(await sync(), 'fresh');
  await clock.advance(METADATA_EVERY_MS);
  assert.equal(await sync(), 'synced');
  account = {...account, userId: 'u2'};
  assert.equal(await sync(), 'synced', 'another user of the same profile and account');
  assert.deepEqual(synced, [{accountId: 7}, {accountId: 7}, {accountId: 7}]);
  account = {id: 7, mode: 'local', authStatus: 'active'};
  assert.equal(await sync(), 'not-cloud');
  assert.deepEqual(await local.get(METADATA_KEY), {});
});
