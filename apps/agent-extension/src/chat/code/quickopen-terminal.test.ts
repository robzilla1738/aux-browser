import assert from 'node:assert/strict';
import path from 'node:path';
import {after, beforeEach, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import type {CodeApi} from './data.ts';
import type {CodeHost} from './parts.tsx';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'Document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'sessionStorage'] as const) {
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : (browser as unknown as Record<string, unknown>)[name], configurable: true, writable: true});
}
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class {observe() {} disconnect() {} unobserve() {}}});
Object.defineProperty(browser.HTMLCanvasElement.prototype, 'getContext', {
  value: () => ({fillStyle: '', fillRect() {}, getImageData: () => ({data: new Uint8ClampedArray([30, 32, 36, 255])})}),
});

let vite: ViteDevServer;
let quickOpenMod: typeof import('./QuickOpen.tsx');
let terminalMod: typeof import('./Terminal.tsx');
let partsMod: typeof import('./parts.tsx');
let dataMod: typeof import('./data.ts');
let fakeXterm: typeof import('./testing/xterm.ts');
{
  const {createServer} = await import('vite');
  const here = import.meta.dirname;
  vite = await createServer({
    configFile: false,
    root: path.join(here, '../../..'),
    appType: 'custom',
    logLevel: 'error',
    resolve: {alias: [{find: /^ghostty-web$/, replacement: path.join(here, 'testing/xterm.ts')}]},
    server: {middlewareMode: true, hmr: false, ws: false},
    optimizeDeps: {noDiscovery: true, include: []},
  });
  quickOpenMod = (await vite.ssrLoadModule('/src/chat/code/QuickOpen.tsx')) as typeof import('./QuickOpen.tsx');
  terminalMod = (await vite.ssrLoadModule('/src/chat/code/Terminal.tsx')) as typeof import('./Terminal.tsx');
  partsMod = (await vite.ssrLoadModule('/src/chat/code/parts.tsx')) as typeof import('./parts.tsx');
  dataMod = (await vite.ssrLoadModule('/src/chat/code/data.ts')) as typeof import('./data.ts');
  fakeXterm = (await vite.ssrLoadModule('/src/chat/code/testing/xterm.ts')) as typeof import('./testing/xterm.ts');
  // Here there is no worker, so the editor colours TypeScript in process: its grammar loads once, before the tests time.
  const highlighter = (await vite.ssrLoadModule('/src/chat/view/code-highlighter.ts')) as typeof import('../view/code-highlighter.ts');
  await highlighter.highlightLinesAsync('const a = 1;\nconst b = 2;\n', 'ts');
}
after(() => vite.close());
beforeEach(() => {
  dataMod.forgetCode();
  browser.localStorage.clear();
  browser.sessionStorage.clear();
  fakeXterm.Terminal.last = undefined;
});

const settled = async (react: typeof import('react'), ms = 25) =>
  react.act(async () => void (await new Promise(resolve => setTimeout(resolve, ms))));

function makeHost(sessionId: string, api: CodeApi): CodeHost {
  return {
    sessionId,
    api,
    chat: {addDraft() {}} as never,
    toast() {},
    openTab() {},
    openBeside() {},
    confirm() {},
  };
}

test('parseQuickOpenQuery parses :line, file:line, @symbol, and file@symbol queries', () => {
  const {parseQuickOpenQuery} = quickOpenMod;
  assert.deepEqual(parseQuickOpenQuery(':42'), {mode: 'file', fileQuery: '', symbolQuery: '', line: 42});
  assert.deepEqual(parseQuickOpenQuery('src/app.ts:128'), {mode: 'file', fileQuery: 'src/app.ts', symbolQuery: '', line: 128});
  assert.deepEqual(parseQuickOpenQuery('@renderDiff'), {mode: 'symbol', fileQuery: '', symbolQuery: 'renderDiff'});
  assert.deepEqual(parseQuickOpenQuery('DiffRenderer@FileDiff'), {mode: 'symbol', fileQuery: 'DiffRenderer', symbolQuery: 'FileDiff'});
  assert.deepEqual(parseQuickOpenQuery('QuickOpen'), {mode: 'file', fileQuery: 'QuickOpen', symbolQuery: ''});
});

test('CodeFileView draws only the rows in view of a 10,000-line file and supports ⌘F search', async () => {
  const {CodeFileView, findFileMatches, preloadCodeEditor} = quickOpenMod;
  const {CodeHostContext} = partsMod;
  const lines = Array.from({length: 10_000}, (_, i) => `export const item_${i + 1} = ${i === 42 ? '"needle_alpha"' : i === 5000 ? '"needle_beta"' : i};`);
  const text = lines.join('\n');
  assert.equal(findFileMatches(lines, 'needle_').length, 2);
  await preloadCodeEditor();

  const react = await import('react');
  const {createRoot} = await import('react-dom/client');

  const api: CodeApi = {
    query: (async procedure => {
      if (procedure === 'file') return {path: 'src/big.ts', text, lines: lines.length, bytes: text.length};
      return [];
    }) as CodeApi['query'],
    mutate: (async () => ({})) as CodeApi['mutate'],
  };
  const host = makeHost('file-virt-session', api);

  const container = browser.document.createElement('div');
  browser.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  try {
    await react.act(async () => {
      root.render(react.createElement(CodeHostContext, {value: host}, react.createElement(CodeFileView, {path: 'src/big.ts', openIn: undefined, onClose() {}})));
    });
    await settled(react, 40);

    const renderedLines = container.querySelectorAll('.cm-line').length;
    assert.ok(renderedLines > 0 && renderedLines < 100, `expected <100 drawn rows for a 10,000-line file, got ${renderedLines}`);

    // Open ⌘F find bar inside CodeFileView
    await react.act(async () => {
      browser.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'f', metaKey: true, bubbles: true, cancelable: true}));
    });
    const input = container.querySelector('.code-inline-find__input') as unknown as HTMLInputElement | null;
    assert.ok(input, '⌘F opened inline file search bar');
    await react.act(async () => {
      Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(input, 'needle_');
      input.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
    });
    assert.equal(container.querySelector('.code-inline-find__count')?.textContent, '1/2');
  } finally {
    await react.act(async () => root.unmount());
    container.remove();
  }
});

test('QuickOpenDialog consumes code.searchFiles for @symbol results and falls back to code.files when unavailable', async () => {
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  const {RepositoryFiles} = quickOpenMod;
  const {CodeHostContext} = partsMod;

  let failSearch = false;
  const api: CodeApi = {
    query: (async procedure => {
      if (procedure === 'searchFiles') {
        if (failSearch) throw new Error('not implemented');
        return {
          files: [{path: 'src/DiffRenderer.tsx', score: 10}],
          symbols: [{name: 'DiffRenderer', kind: 'function', path: 'src/DiffRenderer.tsx', line: 42}],
          total: 1,
          truncated: false,
        };
      }
      if (procedure === 'files') return {files: ['src/DiffRenderer.tsx', 'src/Terminal.tsx']};
      return {};
    }) as CodeApi['query'],
    mutate: (async () => ({})) as CodeApi['mutate'],
  };
  const host = makeHost('qo-session', api);
  const opened: string[] = [];

  const container = browser.document.createElement('div');
  browser.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  try {
    await react.act(async () => {
      root.render(react.createElement(CodeHostContext, {value: host}, react.createElement(RepositoryFiles, {path: undefined, onOpenFile: p => p && void opened.push(p)})));
    });
    await settled(react, 30);

    const input = container.querySelector('input') as unknown as HTMLInputElement;
    await react.act(async () => {
      Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(input, '@Diff');
      input.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
    });
    await settled(react, 110);

    const options = [...container.querySelectorAll('[role="option"]')].map(el => el.textContent);
    assert.ok(options.some(text => text?.includes('DiffRenderer') && text?.includes(':42')), `expected symbol result, got ${JSON.stringify(options)}`);

    // Fallback when code.searchFiles fails
    failSearch = true;
    await react.act(async () => {
      Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(input, 'Term');
      input.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
    });
    await settled(react, 110);
    const fallbackOptions = [...container.querySelectorAll('[role="option"]')].map(el => el.textContent);
    assert.ok(fallbackOptions.some(text => text?.includes('Terminal.tsx')), `expected fallback code.files result, got ${JSON.stringify(fallbackOptions)}`);
  } finally {
    await react.act(async () => root.unmount());
    container.remove();
  }
});

test('an @symbol search with no answer says whether no language server ran, or why it could not start, never "No files match."', async () => {
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  const {RepositoryFiles} = quickOpenMod;
  const {CodeHostContext} = partsMod;

  let languageServers: unknown;
  const api: CodeApi = {
    query: (async procedure => {
      if (procedure === 'searchFiles') return {files: [], symbols: [], total: 0, truncated: false, ...languageServers ? {languageServers} : {}};
      if (procedure === 'files') return {files: ['src/a.ts']};
      return {};
    }) as CodeApi['query'],
    mutate: (async () => ({})) as CodeApi['mutate'],
  };
  const container = browser.document.createElement('div');
  browser.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const shown = async (query: string) => {
    const input = container.querySelector('input') as unknown as HTMLInputElement;
    await react.act(async () => {
      Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(input, query);
      input.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
    });
    await settled(react, 110);
    return container.querySelector('[role="listbox"]')?.textContent;
  };
  try {
    await react.act(async () => {
      root.render(react.createElement(CodeHostContext, {value: makeHost('qo-no-server', api)}, react.createElement(RepositoryFiles, {path: undefined, onOpenFile() {}})));
    });
    await settled(react, 30);

    languageServers = {running: [], unavailable: []};
    assert.equal(await shown('@Missing'), 'No symbols: no language server is running for this repository.');
    languageServers = {running: [], unavailable: [{server: 'typescript', reason: 'Could not find a valid TypeScript installation.'}]};
    assert.equal(await shown('@Gone'), 'No symbols: the typescript language server couldn’t start. Could not find a valid TypeScript installation.');
    languageServers = {running: ['typescript'], unavailable: []};
    assert.equal(await shown('@Nowhere'), 'No symbols match.');
    languageServers = undefined;
    assert.equal(await shown('@Anything'), 'No symbols match.');
    assert.equal(await shown('zzz'), 'No files match.');
  } finally {
    await react.act(async () => root.unmount());
    container.remove();
  }
});

test('Terminal scrollback strips ANSI, searches lines cleanly, and TerminalPanel streams over WS, persists Ghostty across slot switches, and splits side-by-side', async () => {
  const {appendScrollback, searchScrollback, stripAnsi, TerminalPanel} = terminalMod;
  const {CodeHostContext} = partsMod;

  assert.equal(stripAnsi('\x1b[32mPASS\x1b[0m src/app.test.ts'), 'PASS src/app.test.ts');
  const buf = appendScrollback([''], '\x1b[32mPASS\x1b[0m suite 1\nFAIL suite 2\nPASS suite 3');
  const hits = searchScrollback(buf, 'PASS');
  assert.equal(hits.length, 2);
  assert.equal(hits[0]!.line, 1);
  assert.equal(hits[1]!.line, 3);

  const react = await import('react');
  const {createRoot} = await import('react-dom/client');

  type MockWs = {
    url: string;
    protocol: string;
    readyState: number;
    sent: string[];
    onopen: (() => void) | null;
    onmessage: ((ev: {data: string}) => void) | null;
    onerror: (() => void) | null;
    onclose: (() => void) | null;
    send(data: string): void;
    close(): void;
  };
  const sockets: MockWs[] = [];
  const OrigWS = globalThis.WebSocket;
  class FakeWebSocket {
    static OPEN = 1;
    url: string;
    protocol: string;
    readyState = 1;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((ev: {data: string}) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;
    constructor(url: string, protocol = '') {
      this.url = url;
      this.protocol = protocol;
      sockets.push(this);
      queueMicrotask(() => {
        this.onopen?.();
        const parsed = new URL(url);
        const slot = parsed.searchParams.get('slot') ?? 's1';
        this.onmessage?.({
          data: JSON.stringify({
            op: 'ready',
            terminal: 1,
            started: true,
            running: true,
            cwd: '/repo',
            offset: 0,
            command: null,
            last: null,
          }),
        });
        this.onmessage?.({
          data: JSON.stringify({op: 'output', data: `hello from ${slot}\n`, offset: 20}),
        });
      });
    }
    send(data: string) {
      this.sent.push(data);
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  }
  Object.defineProperty(globalThis, 'WebSocket', {value: FakeWebSocket, configurable: true, writable: true});

  const api: CodeApi = {
    query: (async procedure => {
      if (procedure === 'terminalSlots') {
        return {
          terminals: [
            {slot: 's1', number: 1, cwd: '/repo', running: true},
            {slot: 's2', number: 2, cwd: '/repo', running: true},
          ],
        };
      }
      return {};
    }) as CodeApi['query'],
    mutate: (async () => ({ok: true})) as CodeApi['mutate'],
    async socketAddress(wsPath) {
      return {url: `ws://127.0.0.1:21520${wsPath}`, protocol: 'aux.daemon.auth.testtoken'};
    },
  };
  const host = makeHost('term-ws-session', api);

  const container = browser.document.createElement('div');
  browser.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  try {
    await react.act(async () => {
      root.render(
        react.createElement(
          CodeHostContext,
          {value: host},
          react.createElement(TerminalPanel, {label: 'repo', folder: '/repo'}),
        ),
      );
    });
    await settled(react, 50);

    assert.equal(sockets.length, 1);
    assert.match(sockets[0]!.url, /\/code\/terminal\/term-ws-session/);
    assert.equal(sockets[0]!.protocol, 'aux.daemon.auth.testtoken');
    const firstTerm = fakeXterm.Terminal.last!;
    assert.ok(firstTerm, 'slot 1 mounted Ghostty terminal');
    assert.ok(firstTerm.written.some(chunk => chunk.includes('hello from s1')));
    let firstDisposed = false;
    const origDispose = firstTerm.dispose.bind(firstTerm);
    firstTerm.dispose = () => {
      firstDisposed = true;
      origDispose();
    };

    // Switch to Terminal 2 via shell picker: slot 1 stays mounted (parked, NOT disposed!)
    const shell2Btn = container.querySelector('button[aria-label="Terminal 2"]') as unknown as HTMLButtonElement | null;
    assert.ok(shell2Btn, 'Terminal 2 shell switcher button rendered');
    await react.act(async () => shell2Btn.click());
    await settled(react, 50);

    assert.equal(firstDisposed, false, 'slot 1 canvas remains mounted (parked) without disposing');
    assert.equal(container.querySelectorAll('.code-terminal').length, 1, 'only active slot has .code-terminal class');
    assert.equal(container.querySelectorAll('.code-terminal-parked').length, 1, 'inactive slot is parked');

    // Toggle split pane side-by-side: both slots visible simultaneously!
    const splitButton = container.querySelector('button[aria-label="Split side by side"]') as unknown as HTMLButtonElement | null;
    assert.ok(splitButton, 'split-pane button rendered');
    await react.act(async () => splitButton.click());
    await settled(react, 30);
    assert.equal(container.querySelectorAll('.code-terminal-panes--split').length, 1);
    assert.equal(container.querySelectorAll('.code-terminal').length, 2, 'split pane renders two side-by-side terminals');

    // Real Ghostty follows every write, even while reading old output. A replay
    // or a live update keeps the same top row until the user types again.
    const output = async (data: string, reset = false) => react.act(async () => {
      sockets[0]!.onmessage?.({data: JSON.stringify({op: 'output', data, reset})});
    });
    await output(Array.from({length: 100}, (_, i) => 'row ' + i + '\n').join(''));
    assert.equal(firstTerm.getViewportY(), 0);
    firstTerm.scrollToLine(30);
    const reading = firstTerm.history - firstTerm.getViewportY();
    await output('missed one\nmissed two\n');
    assert.equal(firstTerm.history - firstTerm.getViewportY(), reading);
    await output('partial');
    assert.equal(firstTerm.history - firstTerm.getViewportY(), reading);
    firstTerm.type('x');
    assert.equal(firstTerm.getViewportY(), 0);
    await output(' live\n');
    assert.equal(firstTerm.getViewportY(), 0);

    // Open terminal scrollback ⌘F search
    const findButton = container.querySelector('button[aria-label="Find"]') as unknown as HTMLButtonElement | null;
    assert.ok(findButton);
    await react.act(async () => findButton.click());
    const searchInput = container.querySelector('.code-terminal__find input') as unknown as HTMLInputElement | null;
    assert.ok(searchInput);
    await react.act(async () => {
      Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(searchInput, 'hello');
      searchInput.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
    });
    await settled(react, 30);
    assert.equal(container.querySelector('.code-terminal__find .code-inline-find__count')?.textContent, '1/1');
    assert.ok(sockets.some(ws => ws.sent.some(msg => msg.includes('"op":"search"'))), 'sends WS search frame to daemon');
    assert.equal(firstTerm.getViewportY(), firstTerm.history, 'the first row is at the oldest end of the buffer');
    // The daemon counts logical lines. Here a wider earlier line wrapped into
    // two more rows in Ghostty, and the wanted text is in the second row.
    firstTerm.lines.splice(3, 1, 'wrap', 'ped', 'line');
    firstTerm.lines.splice(54, 1, 'split ', 'hello');
    firstTerm.history += 3;
    firstTerm.buffer.active.length = firstTerm.lines.length;
    const request = sockets[0]!.sent.map(msg => JSON.parse(msg)).find(op => op.op === 'search');
    await react.act(async () => {
      sockets[0]!.onmessage?.({data: JSON.stringify({op: 'searchResult', id: request.id, matches: [{line: 53, col: 6, length: 5, text: 'split hello'}]})});
    });
    assert.equal(firstTerm.history - firstTerm.getViewportY() + Math.floor(firstTerm.rows / 2), 55);
    await output('fresh shell\n', true);
    assert.equal(firstTerm.getViewportY(), 0, 'a reset discards the old viewport');
    assert.equal(firstTerm.lines[0], 'fresh shell');
    assert.equal(container.querySelector('.code-terminal__find .code-inline-find__count')?.textContent, '0/0');
  } finally {
    await react.act(async () => root.unmount());
    container.remove();
    Object.defineProperty(globalThis, 'WebSocket', {value: OrigWS, configurable: true, writable: true});
  }
});

test('CodeFileView LineCommentsTray switches to other file when clicking another file comment', async () => {
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  const {CodeFileView, preloadCodeEditor} = quickOpenMod;
  const {CodeHostContext} = partsMod;
  await preloadCodeEditor();
  const lineCommentsMod = (await vite.ssrLoadModule('/src/chat/code/LineComments.tsx')) as typeof import('./LineComments.tsx');

  lineCommentsMod.clearLineComments('jump-file-session');
  lineCommentsMod.addLineComment('jump-file-session', {
    path: 'src/other.ts',
    side: 'file',
    startLine: 42,
    endLine: 42,
    body: 'Check null guard here',
  });

  const api: CodeApi = {
    query: (async procedure => {
      if (procedure === 'file') return {path: 'src/current.ts', text: 'const a = 1;\nconst b = 2;\n', lines: 2, bytes: 25};
      return {};
    }) as CodeApi['query'],
    mutate: (async () => ({})) as CodeApi['mutate'],
  };
  const host = makeHost('jump-file-session', api);
  const selected: Array<{path: string; line?: number}> = [];

  const container = browser.document.createElement('div');
  browser.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  try {
    await react.act(async () => {
      root.render(
        react.createElement(
          CodeHostContext,
          {value: host},
          react.createElement(CodeFileView, {
            path: 'src/current.ts',
            openIn: undefined,
            onSelectFile: (nextPath, line) => selected.push({path: nextPath, ...(line ? {line} : {})}),
            onClose: () => {},
          }),
        ),
      );
    });
    await settled(react, 30);

    // Expand tray and click the comment belonging to src/other.ts:42
    const trayToggle = container.querySelector('.code-comments-tray__toggle') as unknown as HTMLButtonElement | null;
    assert.ok(trayToggle, 'comments tray rendered');
    await react.act(async () => trayToggle.click());
    const jumpBtn = container.querySelector('.code-comments-tray__jump') as unknown as HTMLButtonElement | null;
    assert.ok(jumpBtn, 'comment jump row rendered');
    await react.act(async () => jumpBtn.click());

    assert.deepEqual(selected, [{path: 'src/other.ts', line: 42}], 'switches to other.ts:42 instead of scrolling current.ts');
  } finally {
    await react.act(async () => lineCommentsMod.clearLineComments('jump-file-session'));
    await react.act(async () => root.unmount());
    container.remove();
  }
});

test('QuickOpenDialog retries code.searchFiles after a transient error instead of permanently locking out', async () => {
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  const {QuickOpenDialog} = quickOpenMod;
  const {CodeHostContext} = partsMod;
  const {dispatchCodeCard} = (await vite.ssrLoadModule('/src/chat/code/code.ts')) as typeof import('./code.ts');

  let searchCalls = 0;
  const api: CodeApi = {
    query: (async (procedure, input) => {
      if (procedure === 'searchFiles') {
        searchCalls += 1;
        if (searchCalls === 1) throw new Error('ECONNRESET transient timeout');
        return {
          files: [],
          symbols: [{name: 'RecoveredSymbol', kind: 'function', path: 'src/recovered.ts', line: 12}],
          total: 1,
          truncated: false,
        };
      }
      if (procedure === 'files') return {files: ['src/fallback.ts', String((input as {query?: string})?.query ?? '')].filter(Boolean)};
      return {};
    }) as CodeApi['query'],
    mutate: (async () => ({})) as CodeApi['mutate'],
  };
  const host = makeHost('qo-transient', api);
  dispatchCodeCard('qo-transient', {type: 'finder', open: true});

  const container = browser.document.createElement('div');
  browser.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  try {
    await react.act(async () => {
      root.render(react.createElement(CodeHostContext, {value: host}, react.createElement(QuickOpenDialog, {onOpenFile: () => {}})));
    });
    await settled(react, 20);
    const input = browser.document.querySelector('input[role="combobox"]') as unknown as HTMLInputElement | null;
    assert.ok(input);

    // Query 1 fails transiently
    await react.act(async () => {
      Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(input, '@Rec');
      input.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
    });
    await settled(react, 70);
    assert.equal(searchCalls, 1);

    // Query 2 retries searchFiles and receives LSP symbol hit
    await react.act(async () => {
      Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(input, '@Recovered');
      input.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
    });
    await settled(react, 70);
    assert.equal(searchCalls, 2, 'retries searchFiles after transient failure');
    assert.ok(browser.document.body.textContent?.includes('RecoveredSymbol'), 'renders recovered LSP symbol result');
  } finally {
    dispatchCodeCard('qo-transient', {type: 'finder', open: false});
    await react.act(async () => root.unmount());
    container.remove();
  }
});

test('TerminalPanel resumes WebSocket after transient mid-session disconnect without permanently locking HTTP fallback', async () => {
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  const {TerminalPanel} = terminalMod;
  const {CodeHostContext} = partsMod;

  type SocketLike = {url: string; close(): void; fail(): void};
  const sockets: SocketLike[] = [];
  let attempt = 0;
  const OrigWS = globalThis.WebSocket;
  class FlakyWebSocket {
    static OPEN = 1;
    url: string;
    readyState = 1;
    onopen: (() => void) | null = null;
    onmessage: ((ev: {data: string}) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;
    constructor(url: string) {
      this.url = url;
      const myAttempt = ++attempt;
      sockets.push(this);
      queueMicrotask(() => {
        if (myAttempt === 2) {
          // Simulate daemon restarting during reconnect attempt #2 (fails before ready)
          this.readyState = 3;
          this.onerror?.();
          this.onclose?.();
          return;
        }
        this.onopen?.();
        this.onmessage?.({
          data: JSON.stringify({op: 'ready', terminal: 1, started: myAttempt === 1, running: true, offset: myAttempt === 1 ? 0 : 12}),
        });
        if (myAttempt === 1) {
          this.onmessage?.({data: JSON.stringify({op: 'output', data: 'boot\n', offset: 12})});
        }
      });
    }
    send() {}
    fail() {
      this.readyState = 3;
      this.onclose?.();
    }
    close() {
      this.readyState = 3;
    }
  }
  Object.defineProperty(globalThis, 'WebSocket', {value: FlakyWebSocket, configurable: true, writable: true});

  const api: CodeApi = {
    query: (async procedure => {
      if (procedure === 'terminalSlots') return {terminals: [{slot: null, number: 1, cwd: '/repo', running: true}]};
      if (procedure === 'terminalRead') return {open: true, running: true, terminal: 1, offset: 12, data: '', exitCode: null};
      return {};
    }) as CodeApi['query'],
    mutate: (async () => ({ok: true})) as CodeApi['mutate'],
    async socketAddress(wsPath) {
      return {url: `ws://127.0.0.1:21520${wsPath}`, protocol: 'aux.daemon.auth.testtoken'};
    },
  };
  const host = makeHost('term-ws-reconnect', api);

  const container = browser.document.createElement('div');
  browser.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  try {
    await react.act(async () => {
      root.render(react.createElement(CodeHostContext, {value: host}, react.createElement(TerminalPanel, {label: 'repo', folder: '/repo'})));
    });
    await settled(react, 40);
    assert.equal(sockets.length, 1, 'initial WS connected');
    assert.match(sockets[0]!.url, /replay=1/);

    // Drop the active socket (simulating daemon restart); wait past backoff for attempt #2 (fails) -> HTTP read -> attempt #3 (resumes WS!)
    await react.act(async () => sockets[0]!.fail());
    await settled(react, 700);

    assert.ok(sockets.length >= 3, `expected WS retry after transient reconnect failure, saw ${sockets.length} attempts`);
    assert.match(sockets[2]!.url, /since=12/, 'reconnect resumes from last byte offset');
    assert.match(sockets[2]!.url, /replay=0/, 'reconnect skips 512 KB full replay');
  } finally {
    await react.act(async () => root.unmount());
    container.remove();
    Object.defineProperty(globalThis, 'WebSocket', {value: OrigWS, configurable: true, writable: true});
  }
});
