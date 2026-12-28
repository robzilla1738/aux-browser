// Tests for VisibilityMode (Show all / Hide successful / Hide all / Zen + ⌘F temporary reveal),
// SelectionToolbar positioning & word indexing, TimelineMinimap scrubbing, and ReadAloudBar word sync.
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import type {RunItem, Step, ToolStep} from '../rows.ts';
import type {Turn} from './turns.ts';
import {filterRunForVisibility, isStepVisible, nextVisibilityMode} from './VisibilityMode.ts';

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
const {activeWordIndexAt, ReadAloudBar} = (await vite.ssrLoadModule('/src/chat/view/ReadAloudBar.tsx')) as typeof import('./ReadAloudBar.tsx');
const {readReadAloudPreferences, READ_ALOUD_PREFS_KEY} = (await vite.ssrLoadModule('/src/chat/view/read-aloud-prefs.ts')) as typeof import('./read-aloud-prefs.ts');
const {RunRow, preloadReadAloudControls, telemetryText, formatCost} = (await vite.ssrLoadModule('/src/chat/view/Run.tsx')) as typeof import('./Run.tsx');
const {McpAppChat} = (await vite.ssrLoadModule('/src/chat/mcp/mcp-context.ts')) as typeof import('../mcp/mcp-context.ts');
await preloadReadAloudControls();
const {ChatQoLContext} = (await vite.ssrLoadModule('/src/chat/composer/qol-context.ts')) as typeof import('../composer/qol-context.ts');
const {clampToolbarPosition, wordIndexBeforeOffset} = (await vite.ssrLoadModule('/src/chat/view/SelectionToolbar.tsx')) as typeof import('./SelectionToolbar.tsx');
const {indexFromPointerY, summarizeMinimapTurns, TimelineMinimap} = (await vite.ssrLoadModule('/src/chat/view/TimelineMinimap.tsx')) as typeof import('./TimelineMinimap.tsx');
const {act, createElement} = await import('react');
const {createRoot} = await import('react-dom/client');

after(() => vite.close());

const okTool = (id: string, name = 'read_file'): ToolStep => ({
  kind: 'tool',
  id,
  name,
  arguments: {path: 'a.ts'},
  state: 'done',
  result: {role: 'toolResult', toolCallId: id, toolName: name, content: [{type: 'text', text: 'ok'}], isError: false, timestamp: 1},
  interactions: [],
});
const failedTool = (id: string): ToolStep => ({
  kind: 'tool',
  id,
  name: 'bash',
  arguments: {command: 'pnpm test'},
  state: 'error',
  result: {role: 'toolResult', toolCallId: id, toolName: 'bash', content: [{type: 'text', text: 'failed'}], isError: true, timestamp: 1},
  interactions: [],
});
const waitingTool = (id: string): ToolStep => ({
  kind: 'tool', id, name: 'bash', arguments: {command: 'rm -rf tmp'}, state: 'waiting', result: undefined, interactions: [],
});
const thinkingStep = (id: string): Step => ({kind: 'thinking', id, text: 'Checking build output'});

test('VisibilityMode filters steps accurately across all 4 modes and always reveals waiting approvals and ⌘F matches', () => {
  assert.equal(nextVisibilityMode('show-all'), 'hide-successful');
  assert.equal(nextVisibilityMode('hide-successful'), 'hide-all');
  assert.equal(nextVisibilityMode('hide-all'), 'zen');
  assert.equal(nextVisibilityMode('zen'), 'show-all');

  const ok = okTool('t1');
  const err = failedTool('t2');
  const wait = waitingTool('t3');
  const think = thinkingStep('th1');

  assert.deepEqual(
    [ok, err, wait, think].map(s => isStepVisible(s, 'hide-successful', false)),
    [false, true, true, true],
  );
  assert.deepEqual(
    [ok, err, wait, think].map(s => isStepVisible(s, 'hide-all', false)),
    [false, false, true, false],
  );
  assert.equal(isStepVisible(ok, 'hide-all', true), true, '⌘F match temporarily reveals hidden tool step');
  assert.equal(isStepVisible(think, 'zen', true), true, '⌘F match temporarily reveals hidden thinking step');
});

test('filterRunForVisibility hides intermediate steps and prose in Zen mode until turn end, revealing ⌘F matches', () => {
  const items: RunItem[] = [
    {kind: 'steps', key: 's1', status: 'done', steps: [okTool('t1'), failedTool('t2'), waitingTool('t3')]},
    {kind: 'content', key: 'c1', text: 'Intermediate note about alpha'},
    {kind: 'content', key: 'c2', text: 'Final answer summary'},
  ];

  const zenLive = filterRunForVisibility(items, {mode: 'zen', isStreaming: true, isTurnEnd: false, found: ''});
  assert.equal(zenLive.zenHolding, true);
  assert.equal(zenLive.hiddenStepCount, 2);
  assert.equal(zenLive.hiddenProseCount, 2);
  assert.equal(zenLive.items.length, 1);

  const zenDone = filterRunForVisibility(items, {mode: 'zen', isStreaming: false, isTurnEnd: true, found: ''});
  assert.equal(zenDone.zenHolding, false);
  assert.ok(zenDone.items.some(i => i.kind === 'content' && i.text === 'Final answer summary'));
  assert.ok(!zenDone.items.some(i => i.kind === 'content' && i.text.includes('Intermediate')));

  const zenFind = filterRunForVisibility(items, {
    mode: 'zen',
    isStreaming: false,
    isTurnEnd: true,
    found: 'alpha',
    stepMatchesFn: step => step.id === 't1',
  });
  assert.ok(zenFind.items.some(i => i.kind === 'content' && i.text.includes('alpha')));
  assert.ok(zenFind.items.some(i => i.kind === 'steps' && i.steps.some(s => s.id === 't1')));
});

test('SelectionToolbar word indexing and viewport clamping behave cleanly near edges', () => {
  assert.equal(wordIndexBeforeOffset('One two three four', 0), 0);
  assert.equal(wordIndexBeforeOffset('One two three four', 8), 2);
  assert.equal(wordIndexBeforeOffset('Hello, — world test', 15), 2);

  const flipped = clampToolbarPosition(
    {top: 12, bottom: 32, left: 100, right: 200, width: 100},
    {width: 260, height: 34},
    {width: 1024, height: 768},
  );
  assert.equal(flipped.placement, 'below');
  assert.ok(flipped.top >= 38);

  const clampedLeft = clampToolbarPosition(
    {top: 200, bottom: 220, left: 4, right: 30, width: 26},
    {width: 260, height: 34},
    {width: 1024, height: 768},
  );
  assert.equal(clampedLeft.placement, 'above');
  assert.equal(clampedLeft.left, 8);
});

test('TimelineMinimap hides on short chats (< 4 turns) and renders scrubbable ticks when >= 4 turns and scrollable', () => {
  assert.equal(indexFromPointerY(100, 100, 200, 5), 0);
  assert.equal(indexFromPointerY(200, 100, 200, 5), 2);
  assert.equal(indexFromPointerY(300, 100, 200, 5), 4);
  assert.equal(indexFromPointerY(50, 100, 200, 5), 0);
  assert.equal(indexFromPointerY(500, 100, 200, 5), 4);

  const turns: Turn[] = [
    {key: 'turn/1', rows: [{type: 'user-message', key: 'u1', text: 'Check tests', attachments: [], timestamp: 1, steering: undefined}, {type: 'assistant-activity', key: 'a1', runId: 'r1', timestamp: 2, isStreaming: false, sources: {}, items: [{kind: 'steps', key: 's1', status: 'done', steps: [okTool('x1')]}]}]},
    {key: 'turn/2', rows: [{type: 'user-message', key: 'u2', text: 'Deploy', attachments: [], timestamp: 3, steering: undefined}, {type: 'assistant-activity', key: 'a2', runId: 'r2', timestamp: 4, isStreaming: true, sources: {}, items: [{kind: 'error', key: 'e1', message: 'boom', stopReason: 'error', provider: undefined, diagnostics: undefined, failure: undefined}]}]},
  ];
  const summary = summarizeMinimapTurns(turns);
  assert.deepEqual(summary.map(t => [t.key, t.hasTools, t.hasError, t.isStreaming]), [
    ['turn/1', true, false, false],
    ['turn/2', false, true, true],
  ]);

  const makeChat = (list: Turn[]) => {
    const snapshot = {rows: list.flatMap(turn => turn.rows)};
    return {transcript: {subscribe: () => () => {}, get: () => snapshot}};
  };

  // Fewer than 4 turns stays completely hidden (0 pixels).
  const shortHost = browser.document.createElement('div');
  browser.document.body.appendChild(shortHost);
  const shortRoot = createRoot(shortHost as unknown as HTMLElement);
  act(() => {
    shortRoot.render(createElement(TimelineMinimap, {chat: makeChat(turns) as never}));
  });
  assert.equal(shortHost.querySelector('.timeline-minimap'), null, 'minimap hidden when chat has fewer than 4 turns');
  const arrow = () => {
    const event = new browser.KeyboardEvent('keydown', {altKey: true, key: 'ArrowDown', cancelable: true});
    act(() => void browser.dispatchEvent(event));
    return event.defaultPrevented;
  };
  assert.equal(arrow(), false, 'a short chat leaves Option+Down alone');
  act(() => shortRoot.unmount());
  shortHost.remove();

  // 4+ turns inside a scrollable container with gutter room renders ticks and scrubs cleanly.
  const longTurns: Turn[] = [
    ...turns,
    {key: 'turn/3', rows: [{type: 'user-message', key: 'u3', text: 'Check logs', attachments: [], timestamp: 5, steering: undefined}, {type: 'assistant-activity', key: 'a3', runId: 'r3', timestamp: 6, isStreaming: false, sources: {}, items: [{kind: 'content', key: 'c3', text: 'All green'}]}]},
    {key: 'turn/4', rows: [{type: 'user-message', key: 'u4', text: 'Ship', attachments: [], timestamp: 7, steering: undefined}, {type: 'assistant-activity', key: 'a4', runId: 'r4', timestamp: 8, isStreaming: false, sources: {}, items: [{kind: 'content', key: 'c4', text: 'Shipped'}]}]},
  ];
  const page = browser.document.createElement('div');
  page.className = 'app-chat-page';
  const scroller = browser.document.createElement('div');
  scroller.className = 'chat-list';
  Object.defineProperty(scroller, 'scrollHeight', {value: 1400, configurable: true});
  Object.defineProperty(scroller, 'clientHeight', {value: 600, configurable: true});
  page.appendChild(scroller);
  const host = browser.document.createElement('div');
  browser.document.body.appendChild(host);  
  browser.document.body.appendChild(page);

  const jumped: string[] = [];
  const root = createRoot(host as unknown as HTMLElement);
  act(() => {
    root.render(createElement(TimelineMinimap, {
      chat: makeChat(longTurns) as never,
      containerRef: {current: page as unknown as HTMLElement},
      onJumpToTurn: key => jumped.push(key),
    }));
  });
  const ticks = host.querySelectorAll('.timeline-minimap__tick');
  assert.equal(ticks.length, 4);
  act(() => {
    (ticks[1] as unknown as HTMLButtonElement).click();
  });
  assert.deepEqual(jumped, ['turn/u2']);
  const activeTurn = browser.document.createElement('div');
  activeTurn.className = 'chat-turn';
  activeTurn.dataset.turn = 'turn/u3';
  scroller.appendChild(activeTurn);
  act(() => void scroller.dispatchEvent(new browser.Event('scroll')));
  assert.equal(ticks[2]?.getAttribute('data-active'), 'true');
  for (const attribute of ['hidden', 'inert']) {
    host.setAttribute(attribute, '');
    assert.equal(arrow(), false, `a rail under [${attribute}] leaves Option+Down alone`);
    host.removeAttribute(attribute);
  }
  assert.equal(arrow(), true);
  assert.deepEqual(jumped, ['turn/u2', 'turn/u4']);
  let handledKey: string | undefined;
  scroller.addEventListener('aux:jump-to-turn', event => {
    handledKey = (event as unknown as CustomEvent<{turnKey: string}>).detail.turnKey;
    event.preventDefault();
  });
  act(() => (ticks[0] as unknown as HTMLButtonElement).click());
  assert.equal(handledKey, 'turn/u1');
  assert.deepEqual(jumped, ['turn/u2', 'turn/u4'], 'the page fallback only runs for unhandled jumps');
  act(() => root.unmount());
  host.remove();
  page.remove();
});

test('ReadAloudBar renders whisper-minimal 3-control micro-capsule without duplicated text or voice dropdown, and RunRow renders inline controls', () => {
  const spans = [
    {index: 0, word: 'Aux', startOffset: 0, endOffset: 3, startMs: 0, endMs: 200},
    {index: 1, word: 'reads', startOffset: 4, endOffset: 9, startMs: 220, endMs: 450},
    {index: 2, word: 'fast', startOffset: 10, endOffset: 14, startMs: 480, endMs: 700},
  ];
  assert.equal(activeWordIndexAt(spans, 0), 0);
  assert.equal(activeWordIndexAt(spans, 210), 0);
  assert.equal(activeWordIndexAt(spans, 220), 1);
  assert.equal(activeWordIndexAt(spans, 600), 2);
  assert.equal(activeWordIndexAt([], 100), -1);

  browser.localStorage.removeItem(READ_ALOUD_PREFS_KEY);
  let closed = false;
  const host = browser.document.createElement('div');
  browser.document.body.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  act(() => {
    root.render(createElement(ReadAloudBar, {
      request: {text: 'Aux reads fast', fromWordIndex: 0},
      initialSnapshot: {engine: 'kokoro', voice: 'Daniel', durationMs: 700, words: spans, skippedCodeBlocks: 0, spokenText: 'Aux reads fast'},
      onClose: () => {
        closed = true;
      },
    }));
  });
  assert.equal(host.querySelectorAll('.read-aloud-capsule button').length, 3, 'micro-capsule has at most 3 monochrome controls');
  assert.equal(host.querySelector('select'), null, 'voice picker lives in Settings, not in chat capsule');
  assert.equal(host.textContent?.includes('Aux reads fast'), false, 'never duplicates message prose');
  const speedBtn = host.querySelector('.read-aloud-capsule__speed') as unknown as HTMLButtonElement | null;
  assert.equal(speedBtn?.textContent, '1×');
  act(() => speedBtn?.click());
  assert.equal(speedBtn?.textContent, '1.25×');
  assert.equal(readReadAloudPreferences(browser.localStorage).rate, 1.25);
  assert.equal(host.querySelector('.read-aloud__live')?.textContent, 'Playback speed 1.25x');
  // Shift-click steps speed backward cleanly through 0.75×..2×.
  act(() => {
    speedBtn?.dispatchEvent(new browser.MouseEvent('click', {bubbles: true, shiftKey: true}) as unknown as Event);
  });
  assert.equal(speedBtn?.textContent, '1×');
  act(() => {
    speedBtn?.dispatchEvent(new browser.MouseEvent('click', {bubbles: true, shiftKey: true}) as unknown as Event);
  });
  assert.equal(speedBtn?.textContent, '0.75×');

  const stopBtn = host.querySelector('button[aria-label="Stop"]') as unknown as HTMLButtonElement | null;
  assert.ok(stopBtn);
  act(() => stopBtn.click());
  assert.equal(closed, true);

  // Inline playback controls render inside the speaking message's action row.
  let toggled = 0;
  let stopped = 0;
  const speedSteps: number[] = [];
  act(() => {
    root.render(createElement(ChatQoLContext, {
      value: {
        readAloud: () => {},
        readAloudState: {
          runKey: 'a1',
          isLoading: false,
          isPlaying: true,
          rate: 1.25,
          togglePlay: () => { toggled += 1; },
          cycleSpeed: (step = 1) => { speedSteps.push(step); },
          stop: () => { stopped += 1; },
        },
      },
    }, createElement(RunRow, {
      row: {type: 'assistant-activity', key: 'a1', runId: 'r1', timestamp: Date.UTC(2026, 10, 13, 15, 40), isStreaming: false, sources: {}, items: [{kind: 'content', key: 'c1', text: 'Yes, I am here.'}]},
    })));
  });
  const article = host.querySelector('article.chat-run');
  assert.equal(article?.getAttribute('data-speaking'), 'true');
  const inlinePause = host.querySelector('.chat-read-aloud button[aria-label="Pause"]') as unknown as HTMLButtonElement | null;
  const inlineSpeed = host.querySelector('.chat-read-aloud__speed') as unknown as HTMLButtonElement | null;
  const inlineStop = host.querySelector('.chat-read-aloud button[aria-label="Stop"]') as unknown as HTMLButtonElement | null;
  assert.ok(inlinePause && inlineSpeed && inlineStop);
  assert.equal(inlineStop.getAttribute('title'), null, 'uses Aux kit tooltip instead of native title');
  act(() => inlinePause.click());
  act(() => inlineSpeed.click());
  act(() => {
    inlineSpeed.dispatchEvent(new browser.MouseEvent('click', {bubbles: true, shiftKey: true}) as unknown as Event);
  });
  act(() => inlineStop.click());
  assert.deepEqual([toggled, stopped, speedSteps], [1, 1, [1, -1]]);

  act(() => root.unmount());
  host.remove();
});

test('RunRow reveals live and finished telemetry only on request', () => {
  assert.equal(telemetryText({}), undefined);
  assert.deepEqual(telemetryText({ttftMs: 420, tokensPerSec: 63.6, outputTokens: 312, estimated: true})?.text, 'TTFT 420ms · ~64 tok/s · ~312 tok');
  assert.equal(telemetryText({ttftMs: 420, tokensPerSec: 63.6, outputTokens: 312, costUsd: .0042}, new Set(['speed', 'cost']))?.text, '64 tok/s · $0.0042');
  assert.deepEqual([formatCost(0.0042), formatCost(0.0004), formatCost(1.5)], ['$0.0042', '<$0.001', '$1.50']);

  const listeners = new Set<() => void>();
  const store = <T,>(value: T) => ({subscribe: (listener: () => void) => (listeners.add(listener), () => void listeners.delete(listener)), get: () => value, set: (next: T) => { value = next; listeners.forEach(listener => listener()); }});
  const timestamp = Date.UTC(2026, 10, 13, 15, 40);
  const telemetry = store<Record<string, unknown> | undefined>({ttftMs: 1_200});
  const transcript = store({stream: {messages: [
    {role: 'assistant', content: [{type: 'text', text: 'Done.'}], timestamp, stopReason: 'stop', usage: {input: 900, output: 420, totalTokens: 1_320, cost: {total: 0.0042}}, auxTelemetry: {ttftMs: 400, tokensPerSec: 68.2},
      provider: 'example', model: 'backup', auxFallback: {from: 'example/primary', reason: 'rate_limit'}},
  ]}});
  const chat = {telemetry, transcript, commandOutputs: store({}), toolUpdates: store({})};
  const host = browser.document.createElement('div');
  browser.document.body.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  const row = (isStreaming: boolean) => ({type: 'assistant-activity' as const, key: 'a1', runId: 'r1', timestamp, isStreaming, sources: {}, items: [{kind: 'content' as const, key: 'c1', text: 'Done.'}]});
  const draw = (isStreaming: boolean, value: unknown = chat) => act(() => root.render(createElement(McpAppChat, {value: value as never}, createElement(RunRow, {row: row(isStreaming)}))));
  try {
    const toggle = () => act(() => (host.querySelector('.chat-run__details') as unknown as HTMLElement).click());
    draw(true);
    assert.equal(host.querySelector('.chat-run__telemetry'), null);
    toggle();
    assert.equal(host.querySelector('.chat-run__telemetry')?.textContent, 'TTFT 1.2s');
    act(() => telemetry.set({ttftMs: 1_200, tokensPerSec: 64, outputTokens: 312}));
    assert.equal(host.querySelector('.chat-run__telemetry')?.textContent, 'TTFT 1.2s · 64 tok/s · 312 tok');

    toggle();
    draw(false);
    assert.equal(host.querySelector('.chat-run__telemetry'), null);
    toggle();
    const done = host.querySelector('.chat-run__actions .chat-run__telemetry--done');
    assert.equal(done?.textContent, 'TTFT 400ms · 68 tok/s · 420 tok · $0.0042');
    assert.match(done?.getAttribute('title') ?? '', /Input tokens: 900\nOutput tokens: 420\nTotal tokens: 1,320/);
    assert.equal(done?.previousElementSibling?.tagName, 'TIME');
    assert.equal(done?.nextElementSibling?.textContent, 'example/backup answered because example/primary reached its rate limit.');

    draw(true, null);
    assert.equal(host.querySelector('.chat-run__telemetry'), null, 'no chat, no telemetry, no crash');
    draw(false, null);
    toggle();
    assert.ok(host.querySelector('.chat-run__time'));
    assert.equal(host.querySelector('.chat-run__telemetry'), null);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
