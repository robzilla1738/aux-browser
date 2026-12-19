// Aux's pages: a build's extension (as assembled in a scripts/mac/build.py output's Aux.app, or an extension folder) loaded
// into a headless Chrome for Testing, its pages opened against a throwaway Aux daemon on a seeded home (daemon-perf.mjs's
// `launch`: 30 chats, one of 200 turns). A second build, named with --baseline, is measured the same way to compare.
//
// Measured per page, cold (a fresh browser profile) and warm (the same page loaded again):
// - the JS and CSS the page loads from the extension, raw and gzipped;
// - first contentful paint, largest contentful paint (the first useful paint), and interactive: the latest of the first
//   paint and the last long task's end, on the page's clock (the network is not counted: a page that polls never goes quiet);
// - long tasks over 50 ms during load, and while scrolling the 200-turn chat (30 wheel steps up);
// - the JS heap after load and a garbage collection, and the DOM node count.
//
//   node scripts/perf/pages-perf.mjs (--build <output> | --extension <folder>) [--baseline <output> | --baseline-extension <folder>]
//     [--dist <daemon build>] [--runs 3] [--json out.json] [--pages <name,…>] [--debug <folder>] [--keep]
//   --extension takes an extension folder as assembled, e.g. a build's with freshly built pages copied over it. The daemon
//   is the measured build's own (its web/daemon) or apps/daemon's build. --debug writes each page's screenshot and what it
//   threw, logged and asked of the daemon.
//
// Isolation: nothing reaches a daemon running on this Mac or leaves the machine. The page's requests to the daemon's
// address (127.0.0.1:21520, or 21620 in a development build) are taken over inside the browser (DevTools Fetch) and answered by the harness from the
// throwaway daemon; the browser's own traffic goes to a proxy that refuses it. The daemon's WebSockets are not carried
// (this browser holds a page's loopback requests for a local-network permission), so live updates do not arrive, on
// either build alike. The browser's Aux-only APIs (chrome.auxAccount and the rest) are stood in for by a page script: the
// daemon challenge is signed with the throwaway daemon's key, and the profile context is empty, so a page uses the
// daemon's current account (account 0, the seeded one). The browser is guarded (scripts/lib/guarded-browser.mjs): its own
// home, profile and mock Keychain, and its process group ended on every way out.
import {createPrivateKey} from 'node:crypto';
import {mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import http from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {gzipSync} from 'node:zlib';
import {findChrome, launchChrome} from '../../apps/agent-extension/build/headless-chrome.mjs';
import {DIST, launch} from './daemon-perf.mjs';
import {buildOutput, extensionId} from './inputs.mjs';
import {auxPorts} from '../lib/aux-ports.mjs';

const {values: args} = parseArgs({args: import.meta.main ? process.argv.slice(2) : [], options: {runs: {type: 'string', default: '3'}, json: {type: 'string'},
  build: {type: 'string'}, extension: {type: 'string'}, baseline: {type: 'string'}, 'baseline-extension': {type: 'string'}, dist: {type: 'string'}, keep: {type: 'boolean'},
  debug: {type: 'string'}, pages: {type: 'string'}}});
const RUNS = Number(args.runs);
/** The daemon's address as the pages know it: a release build's or a development build's, whichever is measured. */
export const DAEMONS = [false, true].map(development => `127.0.0.1:${auxPorts(development).daemon}`);
/** DevTools Fetch patterns for the daemon's addresses. */
export const daemonPatterns = () => DAEMONS.map(host => ({urlPattern: `http://${host}/*`, requestStage: 'Request'}));
/** Aux's pages, by their files, in the extension `E` (`chrome-extension://<id>`). */
const pagesOf = (E, chat) => ({'New Tab': `${E}/aux-newtab.html`, Chats: `${E}/aux-app.html#/u/0/tasks/`, 'Chat, 200 turns': `${E}/aux-app.html#/u/0/tasks/${chat}`,
  'Side panel': `${E}/aux-chat.html?frame=panel`, 'Settings: General': `${E}/aux-settings.html#/u/0/settings/general`,
  'Settings: Memory': `${E}/aux-settings.html#/u/0/settings/memories/files`, 'Settings: Models': `${E}/aux-settings.html#/u/0/settings/model`,
  'Tab search': `${E}/aux-tab-search.html`, 'Mini popup': `${E}/aux-minipopup.html`});

/** The proxy every browser request goes through: everything refused, so nothing the browser asks for leaves this Mac (the
 * daemon's requests never get here: the harness answers them inside the browser, `answer`). */
export function proxy() {
  const server = http.createServer((_request, response) => void response.writeHead(403).end('refused by the perf harness'));
  server.on('connect', (_request, socket) => void socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/** The page script standing in for the browser's own APIs, and the observers the measures read. */
export const pageScript = jwk => {
  const {d: _d, key_ops: _ops, ...publicJwk} = jwk;
  return `(() => {
  const keyP = crypto.subtle.importKey('jwk', ${JSON.stringify(jwk)}, {name: 'ECDSA', namedCurve: 'P-256'}, false, ['sign']);
  const pubKeyP = crypto.subtle.importKey('jwk', ${JSON.stringify(publicJwk)}, {name: 'ECDSA', namedCurve: 'P-256'}, false, ['verify']);
  const fromB64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
  const integer = bytes => { let i = 0; while (i < bytes.length - 1 && bytes[i] === 0) i++; bytes = bytes.slice(i); return bytes[0] & 0x80 ? [0, ...bytes] : [...bytes]; };
  const der = raw => { const r = integer(raw.slice(0, 32)), s = integer(raw.slice(32)); return new Uint8Array([0x30, r.length + s.length + 4, 0x02, r.length, ...r, 0x02, s.length, ...s]); };
  const pad32 = bytes => {
    if (bytes.length === 33 && bytes[0] === 0) bytes = bytes.slice(1);
    if (bytes.length > 32) return null;
    const out = new Uint8Array(32);
    out.set(bytes, 32 - bytes.length);
    return out;
  };
  const fromDer = bytes => {
    if (bytes[0] !== 0x30 || bytes[2] !== 0x02) return null;
    const rLen = bytes[3], sTag = 4 + rLen;
    if (bytes[sTag] !== 0x02) return null;
    const sLen = bytes[sTag + 1], r = pad32(bytes.slice(4, sTag)), s = pad32(bytes.slice(sTag + 2, sTag + 2 + sLen));
    if (!r || !s || sTag + 2 + sLen !== bytes.length) return null;
    return new Uint8Array([...r, ...s]);
  };
  const event = () => ({addListener() {}, removeListener() {}, hasListener: () => false});
  const stub = (base = {}) => new Proxy(base, {get: (target, name) => name in target ? target[name] : typeof name !== 'string' ? undefined : name.startsWith('on') ? event() : async () => undefined});
  const auxAccount = {
    getProfileContext: async () => ({}), getProfiles: async () => [], openProfileRoute: async () => ({success: true}),
    onProfileContextChanged: event(),
    async signDaemonAuthChallenge(challenge) {
      const prefix = new TextEncoder().encode('Aux Daemon Auth v1\\0'), bytes = fromB64(challenge);
      const raw = new Uint8Array(await crypto.subtle.sign({name: 'ECDSA', hash: 'SHA-256'}, await keyP, new Uint8Array([...prefix, ...bytes])));
      return {signedChallenge: btoa(String.fromCharCode(...der(raw)))};
    },
    async verifyDaemonProof({nonce, challenge, proof}) {
      const sig = typeof proof === 'string' ? fromDer(fromB64(proof)) : null;
      if (!sig) return {verified: false};
      const prefix = new TextEncoder().encode('Aux Daemon Proof v1\\0');
      const data = new Uint8Array([...prefix, ...fromB64(nonce), ...fromB64(challenge)]);
      return {verified: await crypto.subtle.verify({name: 'ECDSA', hash: 'SHA-256'}, await pubKeyP, sig, data)};
    },
  };
  const auxBrowserPreferences = stub({
    getDefaultBrowserState: async () => ({isDefault: true, canSet: true, policyDisabled: false}),
    getSearchEngines: async () => ({searchEngines: [{id: 'g', name: 'Google'}, {id: 'd', name: 'DuckDuckGo'}], defaultEngineId: 'g'}),
    getRoutingState: async () => ({ok: true, configuration: {revision: 1, rules: []}, profiles: [{id: 'personal', name: 'Personal', spaces: [{id: 'home', name: 'Home'}]}]}),
    getOrganizationSettings: async () => ({success: true, ownerGeneration: 1, revision: 1, cleanup: {enabled: false, inactivityHours: 720, spaceIds: null}, spaces: [{id: 'home', name: 'Home', order: 0}]}),
    getConfirmToQuitEnabled: async () => true,
    getAutoPipEnabled: async () => true,
    getLiveCaptionEnabled: async () => false,
    getDeveloperSettings: async () => ({success: true, developerMode: false, canChange: true, managed: false}),
    getLanguageSettings: async () => ({preferredLanguages: ['en-US'], spellCheckEnabled: true, spellCheckSupported: true}),
    getSupportedLanguages: async () => ({languages: [{code: 'en-US', displayName: 'English (United States)'}, {code: 'de', displayName: 'German'}, {code: 'ja', displayName: 'Japanese'}]}),
    getBrowserVersion: async () => '1.0.0',
    checkForUpdates: async () => ({status: 'updated'}),
    getAutomaticUpdates: async () => ({available: true, enabled: true}),
    getBrowserColorScheme: async () => 'system',
    getFramePresentation: async () => ({success: true, sidebarNavigation: true, minimal: false, peekLinks: false, peekShiftClick: true, peekOtherSites: true, littleAuxLinks: false, addressPosition: 'top'}),
    getDarkPages: async () => 1,
    getWindowStyle: async () => 'standard',
    getDefaultZoom: async () => 1,
    getAlwaysShowFullUrl: async () => false,
    getTabStyle: async () => 'vertical',
    getWindowBackgroundVibrancyEnabled: async () => 'frosted',
    getWindowBackgroundBlur: async () => ({value: 12, max: 40}),
    getFrostedSidebarOpacity: async () => 60,
    getAppIcon: async () => 0,
    getHorizontalTabShrinkEnabled: async () => true,
    getVerticalTabInsertionPosition: async () => 'top',
    getVerticalTabsBookmarksSectionEnabled: async () => true,
    getVerticalTabsSpacesAtBottom: async () => false,
    getTabSwitcherSortByRecentlyUsed: async () => true,
    getAppPreviewsEnabled: async () => true,
    getAppPreviewCalendars: async () => [],
    getAppPreviewMacCalendars: async () => ({access: 'granted', calendars: []}),
    getProfileTheme: async () => ({success: true, scheme: 'system', selected: -1, presets: [], defaultName: 'Default', defaultColor: '#4B5160', defaultShades: {light: ['#F3F3F5', '#DCDDE2', '#B9BCC6'], dark: ['#141518', '#2C2F36', '#4F5462']}, spaceHasTheme: false}),
    getThemeState: async () => ({success: true, revision: 1, tokens: {version: 1, scheme: 'system'}, presets: [], highContrast: false, reducedTransparency: false, nativeScheme: 0}),
    getCrashReports: async () => false,
    getCommandContext: async () => ({
      success: true,
      paletteDocumentId: 'perf-palette',
      mode: 'tabs',
      generation: 'g1',
      nativeInput: {active: false},
      windowId: 1,
      incognito: false,
      activeTabId: 1,
      activeUrl: 'https://github.com/example/project/pulls',
      pictureInPicture: {active: false, available: false},
      developer: {success: true, developerMode: false, devToolsAvailable: true},
      commands: [
        {id: 'ask-aux', commandId: 1, title: 'Ask Aux', enabled: true, shortcut: '⌘J'},
        {id: 'new-window', commandId: 2, title: 'New window', enabled: true, shortcut: '⌘N'},
        {id: 'reload', commandId: 3, title: 'Reload page', enabled: true, shortcut: '⌘R'},
      ],
      contextActions: {pageAvailable: true, selectedAvailable: false, selectedCount: 0},
      windowTabIds: [1, 2, 3],
      organization: {
        ownerGeneration: 'o1',
        revision: '1',
        activeSpaceId: 'home',
        spaces: [{id: 'home', title: 'Home', order: '1'}],
        tabs: [
          {id: 'L1', title: 'GitHub', url: 'https://github.com/example/project/pulls', spaceId: 'home', pinned: false, nativeTabId: 1},
          {id: 'L2', title: 'Figma', url: 'https://www.figma.com/files/recent', spaceId: 'home', pinned: false, nativeTabId: 2},
          {id: 'L3', title: 'Linear — Project', url: 'https://linear.app/example/team/EX/active', spaceId: 'home', pinned: false, nativeTabId: 3},
        ],
      },
    }),
    getKeyboardShortcuts: async () => [],
    commitCommand: async command => command.kind === 'chatSpace'
      ? {success: true, profileId: 'personal', spaceId: 'home', firstSpaceId: 'home', homeSpaceId: 'home'}
      : {success: true},
    getDictationProgress: async () => ({listening: false, acceptsVocabulary: true}),
  });
  const real = globalThis.chrome ?? {};
  const made = {auxAccount, auxBrowserPreferences};
  globalThis.chrome = new Proxy(real, {get: (target, name) => name in target ? target[name] : typeof name === 'string' && name.startsWith('aux') ? (made[name] ??= stub()) : undefined});
  globalThis.__perf = {long: [], paints: {}, lcp: 0};
  new PerformanceObserver(list => { for (const entry of list.getEntries()) __perf.long.push([entry.startTime, entry.duration]); }).observe({type: 'longtask', buffered: true});
  new PerformanceObserver(list => { for (const entry of list.getEntries()) __perf.paints[entry.name] = entry.startTime; }).observe({type: 'paint', buffered: true});
  new PerformanceObserver(list => { for (const entry of list.getEntries()) __perf.lcp = entry.startTime; }).observe({type: 'largest-contentful-paint', buffered: true});
})();`;
};

/** A guarded headless browser with one build's extension, its traffic through `proxyPort`; `extra` adds flags. */
export async function browser(extension, proxyPort, extra = []) {
  const chrome = findChrome();
  if (!chrome) throw new Error('no Chrome for Testing (set AUX_TEST_CHROME, or npx playwright install chromium)');
  const E = `chrome-extension://${extensionId(extension)}`;
  const session = await launchChrome(chrome, [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, `--proxy-server=http://127.0.0.1:${proxyPort}`,
    '--proxy-bypass-list=<-loopback>', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--window-size=1440,900',
    // No local-network permission prompt for the daemon's address: nobody is there to answer it.
    '--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebSockets,PrivateNetworkAccessSendPreflights,PrivateNetworkAccessRespectPreflightResults', ...extra],
  'aux-pages-perf-');
  // The extension's worker starts with the browser.
  await new Promise(resolve => setTimeout(resolve, Number(process.env.AUX_PERF_START_WAIT_MS ?? 1500)));
  // The pages may reach the daemon without a prompt, as Aux's own browser lets them (the permission's name changed across
  // Chrome versions: whichever this one knows is granted).
  for (const permission of ['localNetworkAccess', 'localNetwork', 'loopbackNetwork'])
    await session.send('Browser.grantPermissions', {permissions: [permission], origin: E}).catch(() => {});
  return {...session, origin: E};
}

/** A daemon request the page made, asked of the throwaway daemon and given back to the page as its answer; the bytes
 * answered (undefined when it failed). */
export async function answer(chrome, sessionId, {requestId, request}, daemonPort) {
  const target = new URL(request.url);
  const body = request.postDataEntries ? Buffer.concat(request.postDataEntries.map(entry => Buffer.from(entry.bytes ?? '', 'base64'))) : request.postData === undefined ? undefined : Buffer.from(request.postData);
  try {
    const reply = await new Promise((resolve, reject) => {
      const ask = http.request({host: '127.0.0.1', port: daemonPort, method: request.method, path: target.pathname + target.search, headers: {...request.headers, host: `127.0.0.1:${daemonPort}`},
        timeout: 30_000}, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk)).on('end', () => resolve({status: response.statusCode, headers: response.headers, bytes: Buffer.concat(chunks)})).on('error', reject);
      });
      ask.on('error', reject).on('timeout', () => ask.destroy(new Error('the daemon did not answer in 30 s')));
      ask.end(body);
    });
    const headers = Object.entries(reply.headers).flatMap(([name, value]) => (Array.isArray(value) ? value : [value]).map(item => ({name, value: String(item)})));
    await chrome.send('Fetch.fulfillRequest', {requestId, responseCode: reply.status, responseHeaders: headers, body: reply.bytes.toString('base64')}, sessionId);
    return reply.bytes.length;
  } catch {
    await chrome.send('Fetch.failRequest', {requestId, errorReason: 'Failed'}, sessionId).catch(() => {});
  }
}

const QUIET_MS = 1000, SETTLE_LIMIT_MS = 15_000;
/** Per-page DOM assertions for Aux's own pages: fails loudly if a page is blank, crashed into its error boundary, or missing its main surface. */
const AUX_SCREEN_CHECKS = {
  'New Tab': `Boolean(document.querySelector('input, textarea, [contenteditable]')) && text.length > 0`,
  Chats: `text.includes('Garden notes')`,
  'Chat, 200 turns': `document.querySelectorAll('.chat-turn').length > 0 && /Question \\d+ about the garden beds|treated timber/.test(text)`,
  'Side panel': `Boolean(document.querySelector('[data-chat-input-form]')) && Boolean(document.querySelector('.composer-field, .ProseMirror, textarea, [contenteditable="true"]'))`,
  'Settings: General': `text.includes('Preferred languages') && text.includes('Default search engine') && document.querySelectorAll('button, input, select').length >= 5`,
  'Settings: Memory': `Boolean(document.querySelector('.settings-panes, .settings-body, .settings-page')) && /Memory/i.test(text)`,
  'Settings: Models': `Boolean(document.querySelector('.settings-body, .settings-page')) && /Models/i.test(text) && document.querySelectorAll('button, input, select').length >= 3`,
  'Tab search': `document.querySelectorAll('[role="option"]').length > 0 && text.includes('Figma')`,
  'Mini popup': `Boolean(document.querySelector('[data-chat-input-form]')) && Boolean(document.querySelector('.composer-field, .ProseMirror, textarea, [contenteditable="true"]'))`,
};

/** One page load in `tab`: its resources, paints, interactive time, long tasks, heap and nodes. */
async function load(chrome, sessionId, url, {scroll = false, debug, page, buildName} = {}) {
  const {origin} = chrome;
  const requests = new Map(), done = [], thrown = [], exceptions = [], httpErrors = [];
  let last = performance.now();
  const off = chrome.on(({method, params, sessionId: from}) => {
    if (from !== sessionId) return;
    if (method === 'Network.responseReceived') {
      const {url: responseUrl, status} = params.response;
      requests.set(params.requestId, {url: responseUrl, type: params.type});
      if (status >= 500 || (status >= 400 && DAEMONS.some(host => responseUrl.startsWith(`http://${host}/auth/`)))) httpErrors.push(`${status} ${responseUrl}`);
    }
    if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      last = performance.now();
      if (method === 'Network.loadingFinished') done.push(params.requestId);
    }
    if (method === 'Network.requestWillBeSent') last = performance.now();
    if (method === 'Runtime.exceptionThrown') {
      const message = params.exceptionDetails.exception?.description?.split('\n')[0] ?? params.exceptionDetails.text;
      thrown.push(message);
      exceptions.push(message);
    }
    if (method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(params.type)) thrown.push(`console.${params.type}: ${params.args.map(arg => arg.value ?? arg.description ?? '').join(' ').slice(0, 300)}`);
    if (method === 'Network.responseReceived' && !params.response.url.startsWith(origin)) thrown.push(`${params.response.status} ${params.response.url.slice(0, 160)}`);
    if (method === 'Network.loadingFailed') thrown.push(`failed ${requests.get(params.requestId)?.url ?? params.requestId}: ${params.errorText}`);
  });
  const started = performance.now();
  await chrome.send('Page.navigate', {url}, sessionId);
  // Settled: a second with no request finishing or starting and no new long task.
  let longCount = 0;
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, 200));
    const count = (await chrome.send('Runtime.evaluate', {expression: '__perf.long.length', returnByValue: true}, sessionId))?.result?.value ?? 0;
    if (count !== longCount) {
      longCount = count;
      last = performance.now();
    }
    if (performance.now() - last >= QUIET_MS || performance.now() - started > SETTLE_LIMIT_MS) break;
  }
  const perf = (await chrome.send('Runtime.evaluate', {expression: `JSON.stringify({...__perf, lastResponse: Math.max(0, ...performance.getEntriesByType('resource').map(entry => entry.responseEnd)),
    parsed: performance.getEntriesByType('navigation')[0]?.domInteractive ?? null})`,
    returnByValue: true}, sessionId)).result.value;
  const measured = JSON.parse(perf);
  // Interactive, on the page's own clock: the first paint or the end of the last long task, whichever is later (a page
  // that polls keeps answering responses long after it can be used, so the network is not counted).
  const lastLong = Math.max(0, ...measured.long.map(([at, duration]) => at + duration));
  const result = {fcp: measured.paints['first-contentful-paint'] ?? null, lcp: measured.lcp || null,
    interactive: Math.round(Math.max(measured.paints['first-contentful-paint'] ?? 0, lastLong)),
    parsed: measured.parsed === null ? null : Math.round(measured.parsed), longTasks: measured.long.length, longTaskMs: Math.round(measured.long.reduce((sum, [, duration]) => sum + duration, 0))};
  // What the page loaded from the extension: JS and CSS, raw and gzipped.
  const sizes = {js: 0, jsGzip: 0, css: 0, cssGzip: 0};
  for (const id of done) {
    const entry = requests.get(id);
    if (!entry?.url.startsWith(origin) || !['Script', 'Stylesheet'].includes(entry.type)) continue;
    const body = await chrome.send('Network.getResponseBody', {requestId: id}, sessionId).catch(() => undefined);
    if (!body) continue;
    const bytes = Buffer.from(body.body, body.base64Encoded ? 'base64' : 'utf8'), kind = entry.type === 'Script' ? 'js' : 'css';
    sizes[kind] += bytes.length;
    sizes[`${kind}Gzip`] += gzipSync(bytes).length;
  }
  if (scroll) {
    const before = (await chrome.send('Runtime.evaluate', {expression: '__perf.long.length', returnByValue: true}, sessionId)).result.value;
    for (let step = 0; step < 30; step++) {
      await chrome.send('Input.dispatchMouseEvent', {type: 'mouseWheel', x: 900, y: 450, deltaX: 0, deltaY: -600}, sessionId);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    await new Promise(resolve => setTimeout(resolve, 500));
    const scrolled = JSON.parse((await chrome.send('Runtime.evaluate', {expression: `JSON.stringify(__perf.long.slice(${before}))`, returnByValue: true}, sessionId)).result.value);
    result.scrollLongTasks = scrolled.length;
    result.scrollLongTaskMs = Math.round(scrolled.reduce((sum, [, duration]) => sum + duration, 0));
  }
  if (debug) {
    const shot = await chrome.send('Page.captureScreenshot', {format: 'png'}, sessionId);
    writeFileSync(`${debug}.png`, Buffer.from(shot.data, 'base64'));
    const seen = await chrome.send('Runtime.evaluate', {expression: `(async () => JSON.stringify({auxAccount: typeof chrome.auxAccount, sign: typeof chrome.auxAccount?.signDaemonAuthChallenge,
      html: document.body.innerHTML.length, signed: await chrome.auxAccount?.signDaemonAuthChallenge?.(btoa('x')).then(r => typeof r?.signedChallenge, e => String(e))}))()`, awaitPromise: true, returnByValue: true}, sessionId);
    const timeline = await chrome.send('Runtime.evaluate', {expression: `JSON.stringify([...performance.getEntriesByType('resource').map(entry => [entry.name.split('/').pop().slice(0, 40), Math.round(entry.startTime), Math.round(entry.responseEnd)]),
      ...performance.getEntriesByType('paint').map(entry => [entry.name, Math.round(entry.startTime)]), ...['fetchStart', 'responseStart', 'responseEnd', 'domInteractive', 'domContentLoadedEventStart'].map(key => [key, Math.round(performance.getEntriesByType('navigation')[0]?.[key] ?? 0)]),
      ['domContentLoaded', Math.round(performance.getEntriesByType('navigation')[0]?.domContentLoadedEventEnd ?? 0)]])`, returnByValue: true}, sessionId);
    writeFileSync(`${debug}.txt`, `${url}\n${seen.result?.value ?? JSON.stringify(seen)}\n${timeline.result?.value ?? ''}\n${thrown.join('\n')}\n`);
  }
  const check = page ? AUX_SCREEN_CHECKS[page] : undefined;
  const screenExpr = `(() => { const text = (document.body?.innerText ?? '').trim(); return JSON.stringify({ok: !text.includes('Reload this page to try again.') && (${check ?? 'text.length > 0'}), sample: text.slice(0, 200)}); })()`;
  const screen = JSON.parse((await chrome.send('Runtime.evaluate', {expression: screenExpr, returnByValue: true}, sessionId)).result.value);
  await chrome.send('HeapProfiler.collectGarbage', {}, sessionId);
  const heap = await chrome.send('Runtime.getHeapUsage', {}, sessionId);
  const metrics = Object.fromEntries((await chrome.send('Performance.getMetrics', {}, sessionId)).metrics.map(({name, value}) => [name, value]));
  off();
  const problems = [
    ...httpErrors.map(entry => `HTTP error: ${entry}`),
    ...exceptions.map(entry => `unhandled exception: ${entry}`),
    ...!screen.ok ? [`missing expected screen content (sample: ${JSON.stringify(screen.sample)})`] : [],
  ];
  if (problems.length) throw new Error(`${buildName ?? 'page'} ${page ?? url} failed perf harness assertions:\n  ${problems.join('\n  ')}`);
  return {...result, ...sizes, heapMb: Math.round(heap.usedSize / 1048576 * 10) / 10, nodes: metrics.Nodes};
}

/** One page, cold (a fresh browser) then warm (loaded again in the same tab). */
async function measurePage(extension, url, proxyPort, daemonPort, jwk, {scroll, debug, page, buildName}) {
  const chrome = await browser(extension, proxyPort);
  try {
    // A tab on one of the extension's own documents keeps its process running, as the extension's worker does in Aux's
    // browser: the measured page opens in a warm process, on either build. (Here a worker that needs Aux's own browser
    // APIs cannot start, so without this only such a build's first page would pay for a new process.)
    await chrome.send('Target.createTarget', {url: `${chrome.origin}/manifest.json`});
    await new Promise(resolve => setTimeout(resolve, 300));
    const {targetId} = await chrome.send('Target.createTarget', {url: 'about:blank'});
    const {sessionId} = await chrome.send('Target.attachToTarget', {targetId, flatten: true});
    for (const domain of ['Page', 'Runtime', 'Network', 'Performance']) await chrome.send(`${domain}.enable`, {}, sessionId);
    await chrome.send('Emulation.setDeviceMetricsOverride', {width: 1440, height: 900, deviceScaleFactor: 1, mobile: false}, sessionId);
    await chrome.send('Page.addScriptToEvaluateOnNewDocument', {source: pageScript(jwk)}, sessionId);
    // The daemon's address is answered by the harness itself, from the throwaway daemon, before anything leaves the
    // browser (a page's loopback request never reaches the network in this browser; WebSockets are not carried).
    await chrome.send('Fetch.enable', {patterns: daemonPatterns()}, sessionId);
    chrome.on(({method, params, sessionId: from}) => {
      if (method === 'Fetch.requestPaused' && from === sessionId) void answer(chrome, sessionId, params, daemonPort);
    });
    const cold = await load(chrome, sessionId, url, {scroll, debug, page, buildName});
    await chrome.send('Page.navigate', {url: 'about:blank'}, sessionId);
    await new Promise(resolve => setTimeout(resolve, 300));
    const warm = await load(chrome, sessionId, url, {scroll: false, page, buildName});
    return {cold, warm};
  } finally {
    await chrome.close();
  }
}

const median = values => {
  const sorted = values.filter(value => value !== null && value !== undefined).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
};
const medianOf = runs => Object.fromEntries(Object.keys(runs[0]).map(key => [key, median(runs.map(run => run[key]))]));

if (import.meta.main) await main();

/** The extensions named on the command line, the baseline first, and the daemon build to run them against. */
async function subjects() {
  const extensionOf = async (output, folder) => output ? (await buildOutput(output)).extension : folder && path.resolve(folder);
  const measured = await extensionOf(args.build, args.extension);
  if (!measured) throw new Error('Name the pages to measure: --build <scripts/mac/build.py output> or --extension <folder>');
  const baseline = await extensionOf(args.baseline, args['baseline-extension']);
  const dist = args.dist ? path.resolve(args.dist) : args.build ? (await buildOutput(args.build)).dist : DIST;
  return {dist, builds: [...baseline ? [['baseline', baseline]] : [], ['aux', measured]]};
}

async function main() {
  const {dist, builds} = await subjects();
  const scratch = mkdtempSync(path.join(realpathSync(tmpdir()), 'aux-pages-perf-'));
  const daemon = await launch(dist, scratch);
  const server = await proxy();
  const jwk = createPrivateKey(readFileSync(daemon.keyFile, 'utf8')).export({format: 'jwk'});
  const results = {};
  try {
    for (const [name, extension] of builds) {
      results[name] = {extension, pages: {}};
      for (const [page, url] of Object.entries(pagesOf(`chrome-extension://${extensionId(extension)}`, daemon.longChat))) {
        if (args.pages && !args.pages.split(',').includes(page)) continue;
        const runs = [], debug = args.debug && path.join(args.debug, `${name}-${page.replace(/[^A-Za-z0-9]+/g, '-')}`);
        for (let run = 0; run < RUNS; run++) runs.push(await measurePage(extension, url, server.address().port, daemon.port, jwk, {scroll: page === 'Chat, 200 turns', page, buildName: name, ...debug && run === 0 ? {debug} : {}}));
        results[name].pages[page] = {cold: medianOf(runs.map(run => run.cold)), warm: medianOf(runs.map(run => run.warm))};
        console.error(`${name} ${page}: ${JSON.stringify(results[name].pages[page].cold)}`);
      }
    }
  } finally {
    server.close();
    await daemon.stop();
    if (!args.keep) rmSync(scratch, {recursive: true, force: true});
  }
  if (args.json) writeFileSync(args.json, JSON.stringify(results, null, 2));
  printTable(results);
}

function printTable(results) {
  const names = Object.keys(results), pages = Object.keys(results[names[0]].pages);
  const row = (page, key, when = 'cold') => names.map(name => results[name].pages[page]?.[when]?.[key] ?? '–');
  const lines = ['| page | measure | ' + names.join(' | ') + (names.length === 2 ? ' | change |' : ' |'), '|---|---|' + names.map(() => '---|').join('') + (names.length === 2 ? '---|' : '')];
  const change = values => (names.length === 2 && typeof values[0] === 'number' && typeof values[1] === 'number' && values[0] ? `${Math.round((values[1] - values[0]) / values[0] * 100)}%` : '');
  for (const page of pages) {
    for (const [label, key, when] of [['JS KB (gzip)', 'jsGzip'], ['CSS KB (gzip)', 'cssGzip'], ['JS KB (raw)', 'js'], ['first useful paint ms (cold)', 'lcp'], ['interactive ms (cold)', 'interactive'],
      ['HTML parsed ms (cold)', 'parsed'], ['first useful paint ms (warm)', 'lcp', 'warm'], ['interactive ms (warm)', 'interactive', 'warm'], ['long tasks (load)', 'longTasks'], ['long task ms (load)', 'longTaskMs'],
      ['long tasks (scroll)', 'scrollLongTasks'], ['heap MB', 'heapMb'], ['DOM nodes', 'nodes']]) {
      let values = row(page, key, when);
      if (values.every(value => value === '–' || value === null)) continue;
      if (/KB/.test(label)) values = values.map(value => typeof value === 'number' ? Math.round(value / 1024) : value);
      if (/ms/.test(label)) values = values.map(value => typeof value === 'number' ? Math.round(value) : value);
      lines.push(`| ${page} | ${label} | ${values.join(' | ')}${names.length === 2 ? ` | ${change(values)}` : ''} |`);
    }
  }
  console.log(lines.join('\n'));
}
