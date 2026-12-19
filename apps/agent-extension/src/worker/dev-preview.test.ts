import assert from 'node:assert/strict';
import test from 'node:test';
import {localPreviewAddress} from '../platform/dev-preview.ts';
import type {Tab} from './chrome.ts';
import {connectDevPreview, parseCdpPreviewError, type PreviewErrorBatch} from './dev-preview.ts';
import {fakeEvent, fakePort, settle} from './testing/fakes.ts';

const URL = 'http://localhost:5173/dashboard';
const PHONE = {width: 390, height: 844};

function fixture(options: {busy?: boolean; tab?: Partial<Tab>; holdPick?: boolean; watches?: boolean} = {}) {
  const tab = {id: 5, windowId: 7, url: URL, width: 800, height: 635, ...options.tab};
  const source = {id: 4, windowId: 7};
  const port = fakePort('aux-dev-preview', {tab: source});
  const calls: {tabId: number; method: string; params?: object}[] = [];
  const updated = fakeEvent<(tabId: number, change: {url?: string}, tab: Tab) => void>();
  const removed = fakeEvent<(tabId: number) => void>();
  const detached = fakeEvent<(source: {tabId?: number}) => void>();
  const onEvent = fakeEvent<(source: {tabId?: number}, method: string, params?: Record<string, unknown>) => void>();
  const ingested: PreviewErrorBatch[] = [];
  let hasDisconnected = false;
  port.disconnect = () => { hasDisconnected = true; port.close(); };
  connectDevPreview({
    tab: async tabId => tabId === tab.id ? tab : source,
    targets: async () => [{id: 'preview', tabId: tab.id, url: tab.pendingUrl ?? tab.url, attached: options.busy ?? false, type: 'page'}],
    attach: async tabId => { calls.push({tabId, method: 'attach'}); },
    detach: async tabId => { calls.push({tabId, method: 'detach'}); detached.fire({tabId}); },
    send: async (tabId, method, params) => {
      calls.push({tabId, method, ...(params ? {params} : {})});
      if (method === 'Page.getLayoutMetrics') return {cssVisualViewport: {clientWidth: 800, clientHeight: 635}};
      if (method === 'Page.captureScreenshot') return {data: 'png bytes'};
    },
    pick: async (tabId, _url, signal) => {
      calls.push({tabId, method: 'pick'});
      if (options.holdPick) await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), {once: true}));
      return {component: {label: 'button#open', selector: '#open'}, image: 'crop bytes'};
    },
    updated, removed, detached,
    ...(options.watches ? {onEvent, ingestErrors: (batch: PreviewErrorBatch) => void ingested.push(batch)} : {}),
  }, port);
  port.receive({id: 1, kind: 'bind', tabId: tab.id, address: URL});
  return {port, tab, calls, updated, removed, detached, onEvent, ingested, hasDisconnected: () => hasDisconnected};
}

test('the actual local tab holds the preset and rotation, and capture keeps the selected dimensions', async () => {
  const {port, calls, tab} = fixture();
  port.receive({id: 2, kind: 'resize', size: PHONE});
  port.receive({id: 3, kind: 'resize', size: {width: PHONE.height, height: PHONE.width}});
  port.receive({id: 4, kind: 'capture'});
  await settle();
  assert.deepEqual(port.posted.at(-1), {id: 4, result: {image: 'png bytes', size: {width: 844, height: 390}, url: tab.url}});
  assert.deepEqual(calls.map(each => each.method), ['attach', 'Emulation.setDeviceMetricsOverride', 'Emulation.setDeviceMetricsOverride', 'Page.captureScreenshot', 'Page.getLayoutMetrics']);
  assert.ok(calls.every(each => each.tabId === tab.id));
  assert.deepEqual(calls[1]!.params, {...PHONE, deviceScaleFactor: 1, mobile: false, scale: 635 / 844, screenOrientation: {type: 'portraitPrimary', angle: 0}});
  assert.deepEqual(calls[2]!.params, {width: 844, height: 390, deviceScaleFactor: 1, mobile: false, scale: 800 / 844, screenOrientation: {type: 'landscapePrimary', angle: 90}});
  port.receive({id: 5, kind: 'resize', size: null});
  await settle();
  assert.deepEqual(calls.slice(-2).map(each => each.method), ['Emulation.clearDeviceMetricsOverride', 'detach']);
  port.receive({id: 6, kind: 'capture'});
  await settle();
  assert.deepEqual(port.posted.at(-1), {id: 6, result: {image: 'png bytes', size: {width: 800, height: 635}, url: tab.url}});
  assert.equal(calls.at(-1)?.method, 'detach');
});

test('component and viewport are attached together, and cancel preserves the emulation session', async () => {
  const selected = fixture();
  selected.port.receive({id: 2, kind: 'resize', size: PHONE});
  selected.port.receive({id: 3, kind: 'pick'});
  await settle();
  assert.deepEqual(selected.port.posted.at(-1), {id: 3, result: {image: 'crop bytes', component: {label: 'button#open', selector: '#open'}, size: PHONE, url: URL}});
  assert.equal(selected.calls.some(each => each.method === 'detach'), false);

  const waiting = fixture({holdPick: true});
  waiting.port.receive({id: 2, kind: 'resize', size: PHONE});
  waiting.port.receive({id: 3, kind: 'pick'});
  await settle();
  waiting.port.receive({id: 4, kind: 'cancel-pick'});
  await settle();
  assert.deepEqual(waiting.port.posted.slice(-2), [{id: 4}, {id: 3, error: 'cancelled'}]);
  assert.equal(waiting.calls.at(-1)?.method, 'pick');
});

test('resize may start on the server’s pending tab, while capture waits for the page to commit', async () => {
  const {port, calls} = fixture({tab: {url: '', pendingUrl: URL}});
  port.receive({id: 2, kind: 'resize', size: PHONE});
  port.receive({id: 3, kind: 'capture'});
  await settle();
  assert.deepEqual(port.posted.slice(1), [{id: 2, result: undefined}, {id: 3, error: 'changed'}]);
  assert.deepEqual(calls.map(each => each.method), ['attach', 'Emulation.setDeviceMetricsOverride']);
});

test('an occupied tab, another window, or an invalid request causes no debugger commands', async () => {
  for (const options of [{busy: true}, {tab: {windowId: 8}}, {tab: {url: 'https://example.net'}}]) {
    const {port, calls} = fixture(options);
    port.receive({id: 2, kind: 'resize', size: PHONE});
    await settle();
    assert.equal('error' in (port.posted.at(-1) as object), true);
    assert.equal(calls.length, 0);
  }
  const {port, calls} = fixture();
  port.receive({id: 2, kind: 'resize', size: {width: 87, height: 844}});
  port.receive({id: 3, kind: 'Runtime.evaluate', expression: '42'});
  await settle();
  assert.deepEqual(port.posted.slice(1), [{id: 2, error: 'invalid'}, {id: 3, error: 'invalid'}]);
  assert.equal(calls.length, 0);
});

test('leaving the allowed origin releases the override and fences queued commands', async () => {
  const {port, tab, calls, updated, hasDisconnected} = fixture();
  port.receive({id: 2, kind: 'resize', size: PHONE});
  await settle();
  updated.fire(tab.id, {url: URL + '?day=5'}, tab);
  assert.equal(hasDisconnected(), false);
  updated.fire(tab.id, {url: 'http://localhost:5174/dashboard'}, tab);
  port.receive({id: 3, kind: 'capture'});
  await settle();
  assert.equal(hasDisconnected(), true);
  assert.deepEqual(calls.map(each => each.method), ['attach', 'Emulation.setDeviceMetricsOverride', 'detach']);
  assert.equal(updated.count(), 0);
});

test('only local HTTP origins can use preview controls', () => {
  assert.equal(localPreviewAddress('http://user:token@localhost:6000'), null);
  assert.equal(localPreviewAddress('http://localhost.example:6000'), null);
  assert.equal(localPreviewAddress('file:///tmp/local'), null);
  assert.equal(localPreviewAddress('https://[::1]:443/ok')?.origin, 'https://[::1]');
});

test('CDP events become preview errors: console errors and assertions, exceptions, error logs, bad responses and failures', () => {
  const frame = {callFrames: [{functionName: 'load', url: 'http://localhost:5173/src/app.tsx', lineNumber: 9, columnNumber: 4}]};
  assert.deepEqual(parseCdpPreviewError('Runtime.consoleAPICalled', {type: 'error', timestamp: 5, args: [{type: 'string', value: 'Failed:'}, {type: 'object', description: 'Error: boom'}, {type: 'number', value: 3}], stackTrace: frame}),
    {kind: 'console', error: {type: 'error', source: 'console', text: 'Failed: Error: boom 3', time: 5, url: 'http://localhost:5173/src/app.tsx', line: 10, column: 5, stack: '    at load (http://localhost:5173/src/app.tsx:10:5)'}});
  assert.equal(parseCdpPreviewError('Runtime.consoleAPICalled', {type: 'assert', args: [], timestamp: 1})?.kind, 'console');
  assert.equal(parseCdpPreviewError('Runtime.consoleAPICalled', {type: 'log', args: [{type: 'string', value: 'fine'}]}), undefined);
  assert.deepEqual(parseCdpPreviewError('Runtime.exceptionThrown', {timestamp: 7, exceptionDetails: {text: 'Uncaught', url: 'http://localhost:5173/main.js', lineNumber: 0, columnNumber: 12,
    exception: {type: 'object', description: 'TypeError: x is undefined\n    at main (main.js:1:13)'}}}),
    {kind: 'console', error: {type: 'exception', source: 'javascript', text: 'TypeError: x is undefined', time: 7, url: 'http://localhost:5173/main.js', line: 1, column: 13, stack: '    at main (main.js:1:13)'}});
  assert.deepEqual(parseCdpPreviewError('Log.entryAdded', {entry: {source: 'network', level: 'error', text: 'CORS policy blocked', timestamp: 9, url: 'http://localhost:8080/api'}}),
    {kind: 'console', error: {type: 'error', source: 'network', text: 'CORS policy blocked', time: 9, url: 'http://localhost:8080/api'}});
  assert.equal(parseCdpPreviewError('Log.entryAdded', {entry: {level: 'warning', text: 'meh'}}), undefined);
  assert.deepEqual(parseCdpPreviewError('Network.responseReceived', {requestId: 'r1', type: 'Fetch', response: {url: 'http://localhost:5173/api', status: 500}}),
    {kind: 'request', request: {requestId: 'r1', status: 500, url: 'http://localhost:5173/api', type: 'Fetch'}});
  assert.equal(parseCdpPreviewError('Network.responseReceived', {requestId: 'r2', response: {url: 'http://localhost:5173/', status: 304}}), undefined);
  assert.deepEqual(parseCdpPreviewError('Network.loadingFailed', {requestId: 'r3', errorText: 'net::ERR_CONNECTION_REFUSED', type: 'Script'}),
    {kind: 'request', request: {requestId: 'r3', status: 0, failed: 'net::ERR_CONNECTION_REFUSED', type: 'Script'}});
  assert.equal(parseCdpPreviewError('Network.loadingFailed', {requestId: 'r4', canceled: true}), undefined);
  assert.equal(parseCdpPreviewError('Page.loadEventFired', {}), undefined);
});

test('a watched preview keeps its newest errors, sends each batch to the page and the daemon, and stays attached for capture', async () => {
  const {port, tab, calls, onEvent, ingested} = fixture({watches: true});
  port.receive({id: 2, kind: 'watch-errors'});
  await settle();
  assert.deepEqual(calls.map(each => each.method), ['attach', 'Runtime.enable', 'Log.enable', 'Network.enable']);
  assert.deepEqual(port.posted.at(-1), {id: 2, result: {consoleErrors: [], failedRequests: [], totalCount: 0, latestSeq: 0}});
  onEvent.fire({tabId: 99}, 'Runtime.consoleAPICalled', {type: 'error', args: [{type: 'string', value: 'another tab'}]});
  onEvent.fire({tabId: tab.id}, 'Network.requestWillBeSent', {requestId: 'r1', timestamp: 1, request: {method: 'POST', url: 'http://localhost:5173/api/save'}});
  onEvent.fire({tabId: tab.id}, 'Network.responseReceived', {requestId: 'r1', timestamp: 1.25, type: 'Fetch', response: {url: 'http://localhost:5173/api/save', status: 422}});
  assert.deepEqual(port.posted.at(-1), {event: 'preview-errors', url: 'http://localhost:5173', consoleErrors: [],
    failedRequests: [{requestId: 'r1', status: 422, url: 'http://localhost:5173/api/save', type: 'Fetch', method: 'POST', ms: 250}], totalCount: 1, latestSeq: 1});
  for (let index = 0; index < 205; index++) onEvent.fire({tabId: tab.id}, 'Runtime.consoleAPICalled', {type: 'error', timestamp: index, args: [{type: 'string', value: `error ${index}`}]});
  await settle();
  assert.equal(ingested.length, 206);
  assert.deepEqual(ingested[0]?.failedRequests.map(each => each.method), ['POST']);
  port.receive({id: 3, kind: 'get-errors'});
  port.receive({id: 4, kind: 'capture'});
  await settle();
  const errors = (port.posted.find(message => (message as {id?: number}).id === 3) as {result: {consoleErrors: {text: string}[]; failedRequests: unknown[]; totalCount: number; latestSeq: number}}).result;
  assert.deepEqual([errors.consoleErrors.length, errors.consoleErrors[0]?.text, errors.consoleErrors.at(-1)?.text, errors.failedRequests.length, errors.totalCount, errors.latestSeq], [200, 'error 5', 'error 204', 1, 206, 206]);
  assert.equal(calls.some(each => each.method === 'detach'), false, 'a fit-pane capture leaves the watching debugger attached');
  port.receive({id: 5, kind: 'clear-errors'});
  await settle();
  assert.deepEqual(port.posted.at(-1), {id: 5, result: {consoleErrors: [], failedRequests: [], totalCount: 0, latestSeq: 206}});
  assert.equal(ingested.at(-1)?.reset, true);
  port.close();
  await settle();
  assert.equal(onEvent.count(), 0);
  assert.equal(calls.at(-1)?.method, 'detach');
});

test('watching errors needs the debugger’s events, and the tab to itself', async () => {
  const unheard = fixture();
  unheard.port.receive({id: 2, kind: 'watch-errors'});
  await settle();
  assert.deepEqual([unheard.port.posted.at(-1), unheard.calls.length], [{id: 2, error: 'invalid'}, 0]);
  const busy = fixture({watches: true, busy: true});
  busy.port.receive({id: 2, kind: 'watch-errors'});
  await settle();
  assert.deepEqual([busy.port.posted.at(-1), busy.onEvent.count()], [{id: 2, error: 'in-use'}, 0]);
});

test('watch-errors skips Runtime.enable when console:false or when native watchConsole succeeds', async () => {
  const noConsole = fixture({watches: true});
  noConsole.port.receive({id: 2, kind: 'watch-errors', console: false});
  await settle();
  assert.deepEqual(noConsole.calls.map(each => each.method), ['attach', 'Log.enable', 'Network.enable'], 'skips Runtime.enable when console capture is off');

  const nativeWatched: number[] = [];
  const native = fixture({watches: true});
  const port = fakePort('aux-dev-preview', {tab: {id: 1, windowId: 10}});
  connectDevPreview({
    tab: async id => (id === 5 ? {id: 5, windowId: 10, url: 'http://localhost:5173/'} : {id, windowId: 10, url: 'http://localhost:5173/'}),
    targets: async () => [{id: 't5', type: 'page', tabId: 5, url: 'http://localhost:5173/', attached: false}],
    attach: async id => void native.calls.push({tabId: id, method: 'attach'}),
    detach: async id => void native.calls.push({tabId: id, method: 'detach'}),
    send: async (id, method) => { native.calls.push({tabId: id, method}); return {}; },
    pick: async () => ({component: {label: 'App', selector: '#app', tag: 'div', text: ''}}),
    updated: native.updated,
    removed: native.removed,
    detached: native.detached,
    onEvent: native.onEvent,
    watchConsole: async id => (nativeWatched.push(id), true),
  }, port);
  port.receive({id: 1, kind: 'bind', tabId: 5, address: 'http://localhost:5173'});
  port.receive({id: 2, kind: 'watch-errors'});
  await settle();
  assert.deepEqual(nativeWatched, [5]);
  assert.deepEqual(native.calls.map(each => each.method), ['attach', 'Log.enable', 'Network.enable'], 'browser-side watchConsole avoids Runtime.enable');
});
