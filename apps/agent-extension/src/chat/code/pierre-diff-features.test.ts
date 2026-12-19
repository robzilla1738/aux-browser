import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {parseDiffFromFile, type SelectedLineRange} from '@pierre/diffs';
import {selectDiffPoolMode} from './pierre-worker.ts';
import {acquireDiffVirtualizer, diffLineCount, shouldVirtualizeDiff, VIRTUALIZE_DIFF_LINES} from './pierre-virtualizer.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'Document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'sessionStorage', 'IntersectionObserver'] as const) {
  if (name in browser || name === 'window') {
    Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : (browser as unknown as Record<string, unknown>)[name], configurable: true, writable: true});
  }
}
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class {observe() {} disconnect() {} unobserve() {}}});

let vite: ViteDevServer;
let diffTreeMod: typeof import('./DiffFileTree.tsx');
let lineCommentsMod: typeof import('./LineComments.tsx');
let onLineSelectionEnd: (range: SelectedLineRange | null) => void;
{
  const {createServer} = await import('vite');
  // Emit the selection event at Pierre's React boundary. Parsing, hunk controls and mutations run as shipped.
  const rendererId = '\0test:pierre-react';
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []},
    resolve: {alias: {'@pierre/diffs/react': rendererId}}, plugins: [{
    name: 'test-diff-selection',
    enforce: 'pre',
    resolveId(id) { return id === rendererId ? id : null; },
    load(id) {
      if (id !== rendererId) return null;
      return `import {createContext} from 'react';
        export const WorkerPoolContext = createContext(undefined), VirtualizerContext = createContext(undefined);
        export let select;
        export function FileDiff({options}) { select = options.onLineSelectionEnd; return null; }`;
    },
  }]});
  const pierre = await vite.ssrLoadModule(rendererId);
  onLineSelectionEnd = range => pierre.select(range);
  diffTreeMod = (await vite.ssrLoadModule('/src/chat/code/DiffFileTree.tsx')) as typeof import('./DiffFileTree.tsx');
  lineCommentsMod = (await vite.ssrLoadModule('/src/chat/code/LineComments.tsx')) as typeof import('./LineComments.tsx');
}
after(() => vite.close());

test('a partially staged file stages or unstages the displayed hunk or selected lines and refreshes its diff', async () => {
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  const {ChangedFile} = await vite.ssrLoadModule('/src/chat/code/ChangedFile.tsx') as typeof import('./ChangedFile.tsx');
  await vite.ssrLoadModule('/src/chat/code/DiffRenderer.tsx');
  const {CodeHostContext} = await vite.ssrLoadModule('/src/chat/code/parts.tsx') as typeof import('./parts.tsx');
  const file = {path: 'src/app.ts', status: 'modified' as const, added: 2, removed: 2};
  const before = Array.from({length: 24}, (_, i) => `line ${i + 1}`).join('\n');
  const after = before.replace('line 2\n', 'changed 2\n').replace('line 24', 'changed 24');
  const header = 'diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n';
  const diff = {diff: header + '@@ -2 +2 @@\n-line 2\n+changed 2\n@@ -24 +24 @@\n-line 24\n\\ No newline at end of file\n+changed 24\n\\ No newline at end of file\n', before, after};
  const calls: {action: string; commandId: string; path: string; patch?: string; lineRange?: {start: number; end: number}}[] = [];
  const gate = Promise.withResolvers<void>();
  let reads = 0;
  const value = {sessionId: 'stage-test', chat: {}, api: {
    async query(procedure: string) { assert.equal(procedure, 'fileDiff'); reads++; return diff; },
    async mutate(procedure: string, input: typeof calls[number]) {
      assert.equal(procedure, 'stageHunk');
      calls.push(input);
      if (calls.length === 1) await gate.promise;
      return {ok: true, action: input.action, path: input.path, staged: true, stagedFiles: [input.path]};
    },
  }};
  const host = browser.document.createElement('div');
  browser.document.body.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  const controls = (label: string) => [...host.querySelectorAll('button')].filter(button => button.textContent === label);
  try {
    await react.act(async () => root.render(react.createElement(CodeHostContext, {value: value as never}, react.createElement(ChangedFile, {
      file, revealSeq: 1, diffStyle: 'split', openIn: undefined, canStage: true, stagedInfo: {staged: true, unstaged: true},
    }))));
    assert.equal(host.querySelector('.code-row .code-staged')?.textContent, 'Staged');
    assert.equal(controls('Stage hunk').length, 2);
    await react.act(async () => controls('Stage hunk')[1]!.click());
    assert.ok(controls('Stage hunk')[0]!.disabled && controls('Unstage hunk')[0]!.disabled);
    await react.act(async () => gate.resolve());
    await react.act(async () => controls('Unstage hunk')[1]!.click());
    for (const input of calls) {
      assert.equal(input.path, file.path);
      assert.ok(input.patch?.startsWith(header + '@@ '));
      assert.match(input.patch!, /-line 24\n\\ No newline at end of file\n\+changed 24\n\\ No newline at end of file\n$/);
      assert.doesNotMatch(input.patch!, /-line 2\n/);
    }
    await react.act(async () => onLineSelectionEnd({side: 'additions', start: 4, end: 2}));
    await react.act(async () => controls('Stage lines')[0]!.click());
    await react.act(async () => onLineSelectionEnd({side: 'deletions', start: 1, end: 2}));
    await react.act(async () => controls('Unstage lines')[0]!.click());
    assert.deepEqual(calls.map(call => call.action), ['stage', 'unstage', 'stage', 'unstage']);
    assert.deepEqual(calls.slice(2).map(call => call.lineRange), [{start: 2, end: 4}, {start: 1, end: 2}]);
    assert.equal(new Set(calls.map(call => call.commandId)).size, 4);
    assert.equal(reads, 5);
    await react.act(async () => onLineSelectionEnd({side: 'additions', start: 2, endSide: 'deletions', end: 3}));
    assert.equal(controls('Stage lines').length, 0);
  } finally {
    await react.act(async () => root.unmount());
    host.remove();
  }
});

test('selectDiffPoolMode routes normal diffs to word-line and oversized/minified diffs to none', () => {
  const smallDiff = parseDiffFromFile(
    {name: 'app.ts', contents: 'const a = 1;\n'},
    {name: 'app.ts', contents: 'const a = 2;\n'},
  );
  assert.equal(selectDiffPoolMode(smallDiff), 'word-line');

  const bigDiff = parseDiffFromFile(
    {name: 'big.ts', contents: ''},
    {name: 'big.ts', contents: Array.from({length: 1_050}, (_, i) => `export const v${i} = ${i};`).join('\n')},
  );
  assert.equal(selectDiffPoolMode(bigDiff), 'none');

  const minifiedDiff = parseDiffFromFile(
    {name: 'bundle.js', contents: ''},
    {name: 'bundle.js', contents: `const bundled = "${'x'.repeat(1_100)}";\n`},
  );
  assert.equal(selectDiffPoolMode(minifiedDiff), 'none');
});

test('shouldVirtualizeDiff activates above 200 lines and acquireDiffVirtualizer ref-counts per scroll container', () => {
  const shortDiff = parseDiffFromFile(
    {name: 'short.ts', contents: ''},
    {name: 'short.ts', contents: Array.from({length: 50}, (_, i) => `const a${i} = ${i};`).join('\n')},
  );
  const longDiff = parseDiffFromFile(
    {name: 'long.ts', contents: ''},
    {name: 'long.ts', contents: Array.from({length: VIRTUALIZE_DIFF_LINES + 10}, (_, i) => `const b${i} = ${i};`).join('\n')},
  );
  assert.equal(diffLineCount(shortDiff), 50);
  assert.equal(shouldVirtualizeDiff(shortDiff), false);
  assert.equal(shouldVirtualizeDiff(longDiff), true);

  const container = browser.document.createElement('div') as unknown as HTMLElement;
  const first = acquireDiffVirtualizer(container);
  const second = acquireDiffVirtualizer(container);
  assert.equal(first.virtualizer, second.virtualizer, 'two diffs in one container share one Virtualizer');

  let cleaned = 0;
  const origClean = first.virtualizer.cleanUp.bind(first.virtualizer);
  first.virtualizer.cleanUp = () => {
    cleaned++;
    origClean();
  };
  first.release();
  assert.equal(cleaned, 0, 'not cleaned up while another consumer holds a reference');
  second.release();
  assert.equal(cleaned, 1, 'cleaned up when last consumer releases');
});

test('usePageScheme shares a single MutationObserver across multiple mounted consumers', async () => {
  let observerCount = 0;
  let disconnects = 0;
  const OrigObserver = browser.MutationObserver;
  const callbacks: MutationCallback[] = [];
  class CountingObserver {
    #cb: MutationCallback;
    constructor(cb: MutationCallback) {
      observerCount++;
      this.#cb = cb;
      callbacks.push(cb);
    }
    observe() {}
    disconnect() {
      disconnects++;
    }
    takeRecords() {
      return [];
    }
    trigger() {
      this.#cb([], this as unknown as MutationObserver);
    }
  }
  Object.defineProperty(globalThis, 'MutationObserver', {value: CountingObserver, configurable: true, writable: true});
  try {
    const react = await import('react');
    const {createRoot} = await import('react-dom/client');
    const {usePageScheme} = (await vite.ssrLoadModule('/src/chat/code/pierre-worker.ts')) as typeof import('./pierre-worker.ts');

    browser.document.documentElement.setAttribute('data-aux-scheme', 'light');
    const seen: string[] = [];
    function Probe({id}: {id: number}) {
      const scheme = usePageScheme();
      seen[id] = scheme;
      return react.createElement('span', {'data-scheme': scheme}, `${id}:${scheme}`);
    }
    const host = browser.document.createElement('div');
    browser.document.body.appendChild(host);
    const root = createRoot(host as unknown as HTMLElement);
    await react.act(async () => {
      root.render(react.createElement('div', null, react.createElement(Probe, {id: 0}), react.createElement(Probe, {id: 1}), react.createElement(Probe, {id: 2})));
    });
    assert.equal(observerCount, 1, 'three mounted components share exactly one MutationObserver');
    assert.deepEqual(seen, ['light', 'light', 'light']);

    await react.act(async () => {
      browser.document.documentElement.setAttribute('data-aux-scheme', 'dark');
      callbacks.at(-1)?.([], {} as MutationObserver);
    });
    assert.deepEqual(seen, ['dark', 'dark', 'dark']);

    await react.act(async () => root.unmount());
    assert.equal(disconnects, 1, 'shared MutationObserver disconnects when last subscriber unmounts');
    host.remove();
  } finally {
    Object.defineProperty(globalThis, 'MutationObserver', {value: OrigObserver, configurable: true, writable: true});
  }
});

test('buildDiffTree compresses nested folders, classifies test files, and exposes 4-file progressive batching', () => {
  const {buildDiffTree, DIFF_BATCH_SIZE, isTestFile} = diffTreeMod;
  assert.equal(DIFF_BATCH_SIZE, 4);
  assert.equal(isTestFile('src/chat/code/DiffRenderer.test.tsx'), true);
  assert.equal(isTestFile('src/__tests__/helper.ts'), true);
  assert.equal(isTestFile('pkg/worker_test.go'), true);
  assert.equal(isTestFile('src/chat/code/DiffRenderer.tsx'), false);

  const files = [
    {path: 'src/chat/code/DiffRenderer.tsx', status: 'modified' as const, added: 10, removed: 2},
    {path: 'src/chat/code/ChangedFile.tsx', status: 'modified' as const, added: 5, removed: 1},
    {path: 'src/chat/code/DiffRenderer.test.tsx', status: 'added' as const, added: 40, removed: 0},
    {path: 'README.md', status: 'modified' as const, added: 1, removed: 0},
  ];
  const tree = buildDiffTree(files);
  const dir = tree.find(node => node.kind === 'dir');
  assert.ok(dir && dir.kind === 'dir');
  assert.equal(dir.name, 'src/chat/code', 'single-child folder chains are compressed');
  assert.equal(dir.children.length, 3);
  assert.equal(tree.some(node => node.kind === 'file' && node.name === 'README.md'), true);
});

test('LineComments accumulates multi-file inline comments in sessionStorage and sends them together to composer', async () => {
  const {addLineComment, clearLineComments, formatLineComments, listLineComments, removeLineComment, sendLineCommentsToComposer, updateLineComment} = lineCommentsMod;
  const sessionId = 'test-comments-session';
  clearLineComments(sessionId);

  const c1 = addLineComment(sessionId, {path: 'src/a.ts', startLine: 12, endLine: 15, side: 'additions', body: 'Check null guard here.'});
  const c2 = addLineComment(sessionId, {path: 'src/b.ts', startLine: 40, endLine: 40, side: 'deletions', body: 'Keep fallback export.'});
  assert.equal(listLineComments(sessionId).length, 2);

  updateLineComment(sessionId, c1.id, 'Check null guard and log error.');
  assert.equal(listLineComments(sessionId)[0]?.body, 'Check null guard and log error.');

  const formatted = formatLineComments(listLineComments(sessionId));
  assert.match(formatted, /`src\/a\.ts`/);
  assert.match(formatted, /L12–L15 \(after\)/);
  assert.match(formatted, /`src\/b\.ts`/);
  assert.match(formatted, /L40 \(before\)/);

  // Explicit callback takes precedence
  let received = '';
  const ok1 = await sendLineCommentsToComposer(undefined, listLineComments(sessionId), payload => {
    received = payload.text;
  });
  assert.equal(ok1, true);
  assert.equal(received, formatted);

  // Default fallback calls chat.addDraft and focuses .composer-field
  const composerField = browser.document.createElement('div');
  composerField.className = 'composer-field';
  let focused = false;
  (composerField as unknown as {focus: () => void}).focus = () => {
    focused = true;
  };
  browser.document.body.appendChild(composerField);
  let draftAdded = '';
  const ok2 = await sendLineCommentsToComposer(
    {
      addDraft(text: string) {
        draftAdded = text;
      },
    } as never,
    listLineComments(sessionId),
  );
  assert.equal(ok2, true);
  assert.equal(draftAdded, formatted);
  assert.equal(focused, true);
  composerField.remove();

  removeLineComment(sessionId, c2.id);
  assert.equal(listLineComments(sessionId).length, 1);
  clearLineComments(sessionId);
  assert.equal(listLineComments(sessionId).length, 0);
});

test('sending line comments focuses the main composer with a side chat earlier in the document', async () => {
  const page = browser.document.createElement('div');
  page.className = 'app-chat-page';
  page.innerHTML = '<aside class="app-panel"><div class="chat-frame"><textarea class="composer-field"></textarea></div></aside>'
    + '<div class="chat-frame"><textarea class="composer-field"></textarea></div>';
  browser.document.body.appendChild(page);
  const main = page.querySelectorAll('textarea')[1]!;
  const comments = [{id: 'c', path: 'a.ts', startLine: 1, endLine: 1, side: 'additions' as const, body: 'Check line one.', createdAt: 1}];
  try {
    await lineCommentsMod.sendLineCommentsToComposer({addDraft() {}} as never, comments);
    assert.ok(browser.document.activeElement === main, 'the main composer receives focus');
  } finally {
    page.remove();
  }
});

test('usePierreWorkerPool ref-counts active diff views, terminates idle pools after TTL, cancels on remount, and respawns cleanly', async t => {
  const origWorker = globalThis.Worker;
  let spawned = 0;
  let terminated = 0;
  class FakeDiffWorker extends EventTarget {
    constructor() {
      super();
      spawned += 1;
    }
    postMessage(request: {type?: string; id?: number}) {
      if (request?.type === 'initialize') {
        queueMicrotask(() => {
          this.dispatchEvent(new MessageEvent('message', {data: {type: 'success', requestType: 'initialize', id: request.id}}));
        });
      }
    }
    terminate() {
      terminated += 1;
    }
  }
  globalThis.Worker = FakeDiffWorker as unknown as typeof Worker;
  t.mock.timers.enable({apis: ['setTimeout']});
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  const {IDLE_POOL_TTL_MS, terminatePierreWorkerPools, usePierreWorkerPool} = (await vite.ssrLoadModule('/src/chat/code/pierre-worker.ts')) as typeof import('./pierre-worker.ts');
  terminatePierreWorkerPools();
  const host = browser.document.createElement('div');
  browser.document.body.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  try {
    const seen: unknown[] = [];
    function DiffProbe({slot}: {slot: number}) {
      seen[slot] = usePierreWorkerPool('word-line');
      return react.createElement('span', null, String(slot));
    }

    // Two mounted diff views share one 2-worker pool.
    await react.act(async () => {
      root.render(react.createElement('div', null, react.createElement(DiffProbe, {slot: 0}), react.createElement(DiffProbe, {slot: 1})));
    });
    assert.ok(seen[0]);
    assert.equal(seen[0], seen[1]);
    assert.equal(spawned, 2);
    assert.equal(terminated, 0);

    // Unmounting one consumer keeps the pool alive indefinitely while the other remains mounted.
    await react.act(async () => {
      root.render(react.createElement('div', null, react.createElement(DiffProbe, {slot: 0})));
    });
    t.mock.timers.tick(IDLE_POOL_TTL_MS * 2);
    assert.equal(terminated, 0);

    // Unmounting the last consumer starts the idle TTL; remounting before expiry cancels teardown.
    await react.act(async () => {
      root.render(react.createElement('div', null));
    });
    t.mock.timers.tick(IDLE_POOL_TTL_MS - 1_000);
    assert.equal(terminated, 0);
    await react.act(async () => {
      root.render(react.createElement('div', null, react.createElement(DiffProbe, {slot: 2})));
    });
    assert.equal(seen[2], seen[0], 'remount before TTL reuses existing pool');
    t.mock.timers.tick(IDLE_POOL_TTL_MS * 2);
    assert.equal(terminated, 0, 'remount cancelled idle teardown');

    // Unmounting completely and crossing IDLE_POOL_TTL_MS terminates both workers in the pool.
    await react.act(async () => {
      root.render(react.createElement('div', null));
    });
    t.mock.timers.tick(IDLE_POOL_TTL_MS - 1);
    assert.equal(terminated, 0);
    t.mock.timers.tick(1);
    assert.equal(terminated, 2, 'both pool workers terminated after idle TTL');

    // Mounting again after teardown transparently spawns a fresh pool.
    await react.act(async () => {
      root.render(react.createElement('div', null, react.createElement(DiffProbe, {slot: 3})));
    });
    assert.ok(seen[3] && seen[3] !== seen[0]);
    assert.equal(spawned, 4);

    await react.act(async () => root.unmount());
  } finally {
    t.mock.timers.reset();
    terminatePierreWorkerPools();
    host.remove();
    globalThis.Worker = origWorker;
  }
});
