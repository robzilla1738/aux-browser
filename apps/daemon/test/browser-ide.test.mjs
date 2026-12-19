import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {createCdpConsole} from '../src/browse/console.ts';
import {createNetwork} from '../src/browse/network.ts';
import {chatToolset} from '../src/engine/toolset.ts';

const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-browser-ide-')));
after(() => rmSync(tmp, {recursive: true, force: true}));

function makeBus() {
  const listeners = new Set();
  return {
    emit: event => { for (const fn of [...listeners]) fn(event); },
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

test('createCdpConsole captures pre-attach buffer, console API, exceptions, unhandled rejections, Log entries, stack traces, and child frames', async () => {
  const bus = makeBus();
  const sent = [];
  const errorsSeen = [];
  const page = {
    targetId: 'T-1',
    sessionId: 'S-main',
    url: () => 'http://localhost:3000/app',
    hasSession: sid => sid === 'S-iframe',
    async send(method, params) {
      sent.push([method, params]);
      return {};
    },
  };

  const collector = createCdpConsole({
    currentPage: () => page,
    subscribe: bus.subscribe,
    onError: (targetId, entry) => errorsSeen.push({targetId, id: entry.id, source: entry.source}),
  });

  // Pre-attach event arrives BEFORE observePage / start!
  bus.emit({
    sessionId: 'S-main',
    method: 'Runtime.consoleAPICalled',
    params: {
      type: 'log',
      timestamp: 1700000000,
      args: [{type: 'string', value: 'booted'}, {type: 'object', preview: {properties: [{name: 'ok', value: 'true'}]}}],
    },
  });

  await collector.start(page);
  assert.deepEqual(sent.map(item => item[0]), ['Runtime.enable', 'Log.enable']);

  // Console warning with stack trace
  bus.emit({
    sessionId: 'S-main',
    method: 'Runtime.consoleAPICalled',
    params: {
      type: 'warning',
      timestamp: 1700000001,
      args: [{type: 'string', value: 'deprecated prop'}],
      stackTrace: {callFrames: [{functionName: 'renderCard', url: 'http://localhost:3000/Card.tsx', lineNumber: 41, columnNumber: 7}]},
    },
  });

  // Unhandled rejection in child iframe session
  bus.emit({
    sessionId: 'S-iframe',
    method: 'Runtime.exceptionThrown',
    params: {
      timestamp: 1700000002,
      exceptionDetails: {
        text: 'Uncaught (in promise)',
        url: 'http://localhost:3000/embed.js',
        lineNumber: 9,
        columnNumber: 3,
        exception: {type: 'object', subtype: 'error', description: 'TypeError: Cannot read properties of null'},
        stackTrace: {callFrames: [{functionName: 'fetchUser', url: 'http://localhost:3000/embed.js', lineNumber: 9, columnNumber: 3}]},
      },
    },
  });

  // Browser Log domain error
  bus.emit({
    sessionId: 'S-main',
    method: 'Log.entryAdded',
    params: {
      entry: {
        source: 'network',
        level: 'error',
        text: 'Failed to load resource: 500',
        timestamp: 1700000003000,
        url: 'http://localhost:3000/api/items',
      },
    },
  });

  const summary = collector.summary(page);
  assert.equal(summary.available, true);
  assert.equal(summary.targetId, 'T-1');
  assert.equal(summary.entries.length, 4);
  assert.equal(summary.errorCount, 2);
  assert.equal(summary.warningCount, 1);

  assert.equal(summary.entries[0].text, 'booted {ok: true}');
  assert.equal(summary.entries[1].type, 'warn');
  assert.equal(summary.entries[1].line, 42);
  assert.match(summary.entries[1].stack, /renderCard.*Card\.tsx:42:8/);

  assert.equal(summary.entries[2].source, 'unhandledrejection');
  assert.equal(summary.entries[2].type, 'exception');
  assert.equal(summary.entries[2].frame, 'S-iframe');
  assert.match(summary.entries[2].text, /TypeError: Cannot read properties of null/);

  assert.equal(summary.entries[3].source, 'log');
  assert.match(summary.entries[3].text, /\[network\] Failed to load resource: 500/);

  // Since & errorsOnly filters
  const sinceFirst = collector.entries(page, {since: summary.entries[1].id, errorsOnly: true});
  assert.equal(sinceFirst.length, 2);
  assert.equal(errorsSeen.length, 2);

  collector.clear(page);
  assert.equal(collector.entries(page).length, 0);
  collector.dispose();
});

test('createNetwork supports WebSockets, SSE, Fetch mocking, network/CPU throttling, and device/media/color-scheme emulation', async () => {
  const bus = makeBus();
  const sent = [];
  const failedEvents = [];
  const page = {
    targetId: 'T-net',
    sessionId: 'S-net',
    url: () => 'http://localhost:3000/',
    async send(method, params) {
      sent.push({method, params});
      return {};
    },
  };
  const net = createNetwork({
    currentPage: () => page,
    subscribe: bus.subscribe,
    onFailedRequest: (targetId, entry) => failedEvents.push({targetId, entry}),
  });
  net.start(page);

  // WebSocket frames
  bus.emit({sessionId: 'S-net', method: 'Network.webSocketCreated', params: {requestId: 'ws-1', url: 'ws://localhost:3000/live'}});
  bus.emit({sessionId: 'S-net', method: 'Network.webSocketFrameSent', params: {requestId: 'ws-1', timestamp: 100, response: {opcode: 1, payloadData: '{"ping":1}'}}});
  bus.emit({sessionId: 'S-net', method: 'Network.webSocketFrameReceived', params: {requestId: 'ws-1', timestamp: 101, response: {opcode: 1, payloadData: '{"pong":1}'}}});
  bus.emit({sessionId: 'S-net', method: 'Network.webSocketClosed', params: {requestId: 'ws-1', timestamp: 102}});

  const sockets = net.websockets(page);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].closed, true);
  assert.deepEqual(sockets[0].frames.map(f => [f.direction, f.data]), [['sent', '{"ping":1}'], ['received', '{"pong":1}']]);

  // SSE event
  bus.emit({sessionId: 'S-net', method: 'Network.requestWillBeSent', params: {requestId: 'sse-1', type: 'EventSource', timestamp: 10, wallTime: 1700000000, request: {method: 'GET', url: 'http://localhost:3000/events'}}});
  bus.emit({sessionId: 'S-net', method: 'Network.eventSourceMessageReceived', params: {requestId: 'sse-1', eventName: 'update', eventId: '42', data: '{"ok":true}', timestamp: 10.5}});
  const sseList = net.sse(page);
  assert.equal(sseList.length, 1);
  assert.equal(sseList[0].eventName, 'update');
  assert.equal(sseList[0].url, 'http://localhost:3000/events');

  // HTTP 500 triggers onFailedRequest
  bus.emit({sessionId: 'S-net', method: 'Network.requestWillBeSent', params: {requestId: 'r-500', type: 'Fetch', timestamp: 20, wallTime: 1700000001, request: {method: 'POST', url: 'http://localhost:3000/api/save'}}});
  bus.emit({sessionId: 'S-net', method: 'Network.responseReceived', params: {requestId: 'r-500', type: 'Fetch', response: {status: 500, statusText: 'ISE', mimeType: 'application/json', headers: {}}}});
  assert.equal(failedEvents.length, 1);
  assert.equal(failedEvents[0].entry.status, 500);

  // Request mocking (`Fetch.enable`, fulfill matching, continue non-matching, unmock -> `Fetch.disable`)
  const mocked = await net.mock({id: 'm1', urlPattern: '*://localhost:3000/api/user*', method: 'GET', status: 200, contentType: 'application/json', body: '{"name":"Alex"}', times: 1}, page);
  assert.equal(mocked.id, 'm1');
  assert.ok(sent.some(item => item.method === 'Fetch.enable'));

  bus.emit({sessionId: 'S-net', method: 'Fetch.requestPaused', params: {requestId: 'pause-1', request: {url: 'http://localhost:3000/api/user?id=1', method: 'GET'}, resourceType: 'Fetch'}});
  bus.emit({sessionId: 'S-net', method: 'Fetch.requestPaused', params: {requestId: 'pause-2', request: {url: 'http://localhost:3000/other', method: 'GET'}, resourceType: 'Fetch'}});
  await new Promise(resolve => setTimeout(resolve, 10));

  const fulfilled = sent.find(item => item.method === 'Fetch.fulfillRequest' && item.params.requestId === 'pause-1');
  assert.ok(fulfilled, 'matching paused request must be fulfilled');
  assert.equal(fulfilled.params.responseCode, 200);
  assert.equal(Buffer.from(fulfilled.params.body, 'base64').toString('utf8'), '{"name":"Alex"}');
  const continued = sent.find(item => item.method === 'Fetch.continueRequest' && item.params.requestId === 'pause-2');
  assert.ok(continued, 'non-matching paused request must be continued');
  // Rule had times=1 so it auto-expired
  assert.equal(net.mocks(page).length, 0);
  await net.unmock(undefined, page);
  assert.ok(sent.some(item => item.method === 'Fetch.disable'));

  // Network + CPU throttling
  const throttled = await net.throttle({preset: 'slow-3g', cpuRate: 4}, page);
  assert.equal(throttled.latencyMs, 400);
  assert.equal(throttled.cpuRate, 4);
  assert.ok(sent.some(item => item.method === 'Network.emulateNetworkConditions' && item.params.latency === 400));
  assert.ok(sent.some(item => item.method === 'Emulation.setCPUThrottlingRate' && item.params.rate === 4));

  // Device + dark mode emulation + reset
  const emu = await net.emulate({device: 'iphone-15', colorScheme: 'dark', reducedMotion: 'reduce'}, page);
  assert.equal(emu.width, 393);
  assert.equal(emu.colorScheme, 'dark');
  assert.ok(sent.some(item => item.method === 'Emulation.setDeviceMetricsOverride' && item.params.width === 393 && item.params.mobile === true));
  assert.ok(sent.some(item => item.method === 'Emulation.setEmulatedMedia' && item.params.features.some(f => f.name === 'prefers-color-scheme' && f.value === 'dark')));
  await net.emulate({device: 'reset'}, page);
  assert.ok(sent.some(item => item.method === 'Emulation.clearDeviceMetricsOverride'));
});

test('toolset exposes browser_console, browser_network, and browser_screenshot_diff with proper read-only gating', async () => {
  const workDir = path.join(tmp, 'tools');
  const account = path.join(workDir, 'task', 'u', '0');
  const proj = path.join(workDir, 'proj');
  mkdirSync(proj, {recursive: true});

  const fakeRepl = {
    toolState: {},
    send: async () => ({}),
    run: async () => ({content: [{type: 'text', text: 'ok'}], details: {elapsedMs: 1}}),
    currentPage: () => null,
    releasePage: async () => false,
    closeTab: async () => false,
    readSource: async () => ({url: '', text: ''}),
    renderSearch: async () => ({url: '', results: [], challenge: false, consent: false}),
    renderPage: async () => ({url: '', text: ''}),
    cookiesFor: async () => '',
    dispose: async () => {},
    interrupted: () => false,
    getConsole: async () => ({
      available: true,
      targetId: 'T-1',
      url: 'http://localhost:3000',
      entries: [{id: 1, type: 'error', source: 'console', text: 'boom', time: Date.now()}],
      errorCount: 1,
      warningCount: 0,
    }),
    getNetwork: async () => ({
      available: true,
      targetId: 'T-1',
      url: 'http://localhost:3000',
      capturing: true,
      entries: [{requestId: 'r1', method: 'GET', url: 'http://localhost:3000/api', type: 'Fetch', status: 500, mimeType: 'application/json', size: 12, ms: 42}],
      failedCount: 1,
    }),
    networkAction: async opts => ({ok: true, action: opts.action}),
    diffScreenshot: async opts => opts.action === 'baseline'
      ? {action: 'baseline', name: opts.name ?? 'default', bytes: 128}
      : {action: 'compare', matches: false, changedPixels: 12, changedRatio: 0.02, width: 100, height: 100, imageBase64: 'iVBORw0KGgo='},
  };

  const toolset = chatToolset(
    {id: 'c-browser', cwd: proj, permissionMode: 'read-only', browserBinding: {profileId: 'Default', windowId: 2}},
    {
      controlHome: path.join(workDir, 'control'),
      taskHome: path.join(workDir, 'task'),
      accountRoot: account,
      saveToolState() {},
      openRepl: async () => fakeRepl,
    },
  );

  assert.ok(toolset.names.includes('browser_console'));
  assert.ok(toolset.names.includes('browser_network'));
  assert.ok(toolset.names.includes('browser_screenshot_diff'));

  // Read-only gating: inspection allowed, mutating actions denied.
  assert.equal(toolset.permit({tool: 'browser_console', args: {action: 'read'}}).verdict, 'allow');
  assert.equal(toolset.permit({tool: 'browser_network', args: {action: 'entries'}}).verdict, 'allow');
  assert.equal(toolset.permit({tool: 'browser_network', args: {action: 'mock', mock: {urlPattern: '*'}} }).verdict, 'deny');
  assert.equal(toolset.permit({tool: 'browser_network', args: {action: 'throttle', throttle: {preset: 'offline'}}}).verdict, 'deny');
  assert.equal(toolset.permit({tool: 'browser_network', args: {action: 'emulate', emulate: {device: 'iphone-15'}}}).verdict, 'deny');
  assert.equal(toolset.permit({tool: 'browser_screenshot_diff', args: {action: 'compare'}}).verdict, 'allow');
  assert.equal(toolset.permit({tool: 'browser_screenshot_diff', args: {action: 'compare', path: 'out.png'}}).verdict, 'deny');

  // Execute direct tools
  const consoleRes = await toolset.tools.find(t => t.name === 'browser_console').execute('bc1', {action: 'read'});
  assert.match(consoleRes.content[0].text, /boom/);
  const netRes = await toolset.tools.find(t => t.name === 'browser_network').execute('bn1', {action: 'entries', failed_only: true});
  assert.match(netRes.content[0].text, /GET 500 Fetch/);
  const diffRes = await toolset.tools.find(t => t.name === 'browser_screenshot_diff').execute('bd1', {action: 'compare', name: 'before'});
  assert.match(diffRes.content[0].text, /12 changed pixels/);
  assert.equal(diffRes.content[1].type, 'image');
  assert.equal(diffRes.content[1].mimeType, 'image/png');
});
