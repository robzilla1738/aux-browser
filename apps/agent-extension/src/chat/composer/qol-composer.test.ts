// Tests for QoL Composer features: mention-preserving ArrowUp/Down history, 32 KiB UTF-8 paste threshold,
// local folder drag-drop path attachment, /btw command, 1Password secret ref validation & masked SecretRequestCard,
// ranked microphones, transcript cleanup, Context Inspector breakdown & provenance, and ShortcutSheet.
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {formatBytes, formatUptime} from '../../settings/pages/diagnostics-definition.ts';
import type {Attachment} from '../messages.ts';
import {droppedFiles, isLongPastedText, PASTED_TEXT_BYTES, pastedText} from './attachments.ts';
import {cleanDictatedTextLocal, rankMicrophones} from './dictation-api.ts';
import {recalledEntry, richHistoryOf} from './draft.ts';
import {commandIn} from './menus.ts';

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
const {estimateContextBreakdown, groupTopItems, normalizeBreakdown, ContextInspector} = (await vite.ssrLoadModule('/src/chat/composer/view/ContextInspector.tsx')) as typeof import('./view/ContextInspector.tsx');
const {DictateButton, DictationSettingsPopover, DictationView} = (await vite.ssrLoadModule('/src/chat/composer/view/Dictation.tsx')) as typeof import('./view/Dictation.tsx');
const {isValidOnePasswordRef, SecretRequestCard} = (await vite.ssrLoadModule('/src/chat/composer/view/SecretRequestCard.tsx')) as typeof import('./view/SecretRequestCard.tsx');
const {ShortcutSheet} = (await vite.ssrLoadModule('/src/chat/composer/view/ShortcutSheet.tsx')) as typeof import('./view/ShortcutSheet.tsx');
const {cacheStats, formatCountdown, groupSchemas, limitDot} = (await vite.ssrLoadModule('/src/chat/composer/view/ContextInspector.tsx')) as typeof import('./view/ContextInspector.tsx');
const {diffLines, RawPayloadDialog} = (await vite.ssrLoadModule('/src/chat/composer/view/RawPayloadDialog.tsx')) as typeof import('./view/RawPayloadDialog.tsx');
const {ChatQoLContext} = (await vite.ssrLoadModule('/src/chat/composer/qol-context.ts')) as typeof import('./qol-context.ts');
const {DaemonError} = (await vite.ssrLoadModule('/src/platform/daemon.ts')) as typeof import('../../platform/daemon.ts');
const {act, createElement} = await import('react');
const {createRoot} = await import('react-dom/client');

after(() => vite.close());

test('richHistoryOf and recalledEntry preserve mention attachments intact across ArrowUp/ArrowDown', () => {
  const fileMention: Attachment = {id: 'file:a.ts', type: 'file', name: 'a.ts', path: 'src/a.ts'};
  const tabMention: Attachment = {id: 'tab:1', type: 'tab', targetId: '1', name: 'Docs', url: 'https://example.com'};
  const draftMention: Attachment = {id: 'file:draft.ts', type: 'file', name: 'draft.ts', path: 'src/draft.ts'};

  const hist = richHistoryOf([
    {text: 'Explain @a.ts', attachments: [fileMention]},
    {text: 'Summarize @Docs', attachments: [tabMention]},
  ]);
  const first = recalledEntry(hist, 'older', {text: '', attachments: [draftMention], isCaretOnFirstLine: true})!;
  assert.equal(first.text, 'Summarize @Docs');
  assert.deepEqual(first.attachments.map(a => a.id), ['tab:1']);

  const second = recalledEntry(first.history, 'older', {text: first.text, attachments: first.attachments, isCaretOnFirstLine: true})!;
  assert.equal(second.text, 'Explain @a.ts');
  assert.deepEqual(second.attachments.map(a => a.id), ['file:a.ts']);

  const backToFirst = recalledEntry(second.history, 'newer', {text: second.text, attachments: second.attachments, isCaretOnFirstLine: true})!;
  assert.equal(backToFirst.text, 'Summarize @Docs');

  const home = recalledEntry(backToFirst.history, 'newer', {text: backToFirst.text, attachments: backToFirst.attachments, isCaretOnFirstLine: true})!;
  assert.equal(home.text, '');
  assert.deepEqual(home.attachments.map(a => a.id), ['file:draft.ts']);
});

test('32 KiB UTF-8 byte threshold converts large pastes and counts multibyte characters accurately', () => {
  assert.equal(PASTED_TEXT_BYTES, 32 * 1024);
  assert.equal(isLongPastedText('a'.repeat(32 * 1024 - 1)), false);
  assert.equal(isLongPastedText('a'.repeat(32 * 1024)), true);
  assert.equal(isLongPastedText('🚀'.repeat(8_192)), true);
  const chip = pastedText('x'.repeat(34 * 1024), 'p1', s => `b64:${s.length}`);
  assert.equal(chip.pastedText.byteLength, 34 * 1024);
});

test('droppedFiles attaches local folder path references without uploading when URI list or File.path is provided', () => {
  const dirItem = {
    kind: 'file',
    webkitGetAsEntry: () => ({isDirectory: true, name: 'my-repo'}),
    getAsFile: () => null,
  };
  const transfer = {
    items: [dirItem] as unknown as DataTransferItemList,
    files: [] as unknown as FileList,
    getData: (type: string) => (type === 'text/uri-list' ? 'file:///Users/alice/code/my-repo\n' : ''),
  };
  const result = droppedFiles(transfer);
  assert.equal(result.hasFolder, false);
  assert.equal(result.files.length, 0);
  assert.deepEqual(result.folders, [{name: 'my-repo', path: '/Users/alice/code/my-repo'}]);

  const unresolved = droppedFiles({
    items: [dirItem] as unknown as DataTransferItemList,
    files: [] as unknown as FileList,
    getData: () => '',
  });
  assert.equal(unresolved.hasFolder, true);
  assert.equal(unresolved.folders.length, 0);
});

test('/btw slash command parses side-chat questions cleanly', () => {
  assert.deepEqual(commandIn('/btw what changed in build 777?'), {
    command: 'btw',
    rest: 'what changed in build 777?',
  });
  assert.deepEqual(commandIn('/btw'), {command: 'btw', rest: ''});
});

test('SecretRequestCard validates op:// refs (including spaces and ?attribute=), masks direct input, and scrubs value after submit', () => {
  assert.equal(isValidOnePasswordRef('op://Engineering/Stripe/api_key'), true);
  assert.equal(isValidOnePasswordRef('op://Personal/GitHub/Tokens/pat'), true);
  assert.equal(isValidOnePasswordRef('op://Private/Stripe Webhook/signing secret'), true);
  assert.equal(isValidOnePasswordRef('op://Private/GitHub/one-time password?attribute=otp'), true);
  assert.equal(isValidOnePasswordRef('op://OnlyVault/NoField'), false);
  assert.equal(isValidOnePasswordRef('sk-live-secret-not-op'), false);

  const answers: unknown[] = [];
  const host = browser.document.createElement('div');
  browser.document.body.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  act(() => {
    root.render(createElement(SecretRequestCard, {
      chat: undefined as never,
      waiting: undefined as never,
      isAnswering: false,
      request: {
        name: 'STRIPE_API_KEY',
        label: 'Stripe API key',
        description: 'Used for running local webhook tests.',
        lifetimeSeconds: 604800,
        delivery: 'env',
        envVar: 'STRIPE_API_KEY',
        supportsOnePassword: true,
      },
      onSubmit: answer => answers.push(answer),
    }));
  });
  const input = host.querySelector('input.secret-card__input') as unknown as HTMLInputElement | null;
  assert.ok(input);
  assert.equal(input.type, 'password', 'secret input starts masked');
  assert.match(host.querySelector('.secret-card__description summary')!.textContent!, /Up to 7 days/);
  assert.equal(host.querySelector('.secret-card__description')!.hasAttribute('open'), false);
  assert.equal(input.getAttribute('autocomplete'), 'new-password');

  // Switch to 1Password mode and submit a valid op:// ref.
  const opTab = ([...host.querySelectorAll('[role="tab"]')] as unknown as HTMLButtonElement[]).find(btn => btn.textContent?.includes('1Password'));
  assert.ok(opTab);
  act(() => opTab.click());
  const opInput = host.querySelector('input.secret-card__input') as unknown as HTMLInputElement | null;
  assert.ok(opInput);
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!;
    setter.call(opInput, 'op://Engineering/Stripe/api_key');
    opInput.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  const submit = ([...host.querySelectorAll('button')] as unknown as HTMLButtonElement[]).find(btn => btn.textContent?.includes('Provide privately'));
  assert.ok(submit);
  act(() => submit.click());
  assert.deepEqual(answers, [{mode: 'onepassword', reference: 'op://Engineering/Stripe/api_key'}]);
  assert.equal(host.textContent?.includes('op://Engineering/Stripe/api_key'), false, 'secret ref scrubbed from DOM after submit');

  act(() => root.unmount());
  host.remove();
});

test('dictation microphone ranking demotes Bluetooth earbuds and local transcript cleaner handles fillers + scratch that', () => {
  const ranked = rankMicrophones([
    {deviceId: 'bt', label: 'AirPods Pro'},
    {deviceId: 'mac', label: 'MacBook Pro Microphone'},
    {deviceId: 'usb', label: 'Elgato Wave:3 USB'},
  ]);
  assert.deepEqual(ranked.map(m => m.deviceId), ['usb', 'mac', 'bt']);
  assert.equal(cleanDictatedTextLocal('Um, switch to branch dev scratch that main'), 'Switch to branch main');
});

test('ContextInspector lists only non-zero categories, groups duplicate heaviest items, and tucks Details behind a disclosure', () => {
  const est = estimateContextBreakdown({
    sessionId: 's1',
    provider: 'anthropic',
    modelId: 'claude-sonnet-4-5',
    messages: [
      {role: 'user', content: 'Review my repo', timestamp: 1},
      {role: 'assistant', content: [{type: 'text', text: 'Looking at files now.'}], timestamp: 2, stopReason: 'stop'},
    ],
    totalUsed: 12_000,
    contextWindow: 200_000,
    windowSource: 'pinned',
    autoCompactThreshold: 170_000,
    skillCount: 3,
  });
  assert.equal(est.categories.length, 11);
  assert.equal(est.windowSource, 'pinned');
  assert.equal(est.measurement?.tokens, 12000);
  assert.equal(est.totalUsed, est.categories.reduce((sum, row) => sum + row.tokens, 0));
  assert.notEqual(est.totalUsed, 12000);
  const norm = normalizeBreakdown({...est, categories: [{id: 'conversation', label: 'Conversation', tokens: 5000, share: 0.5}]});
  assert.equal(norm.categories.length, 11);
  assert.equal(norm.categories.find(c => c.id === 'agents_md')?.tokens, 0);

  const grouped = groupTopItems([
    {category: 'conversation', label: 'browser_act', tokens: 2400},
    {category: 'conversation', label: 'browser_act', tokens: 2300},
    {category: 'conversation', label: 'browser_act', tokens: 2100},
    {category: 'skills', label: 'Skills', tokens: 3300},
  ]);
  assert.deepEqual(grouped.map(g => [g.label, g.count, g.tokens]), [
    ['browser_act', 3, 6800],
    ['Skills', 1, 3300],
  ]);

  const atom = <T,>(value: T) => ({subscribe: () => () => {}, get: () => value});
  const fakeChat = {
    transcript: atom({stream: {messages: [{role: 'user', content: 'Review my repo', timestamp: 1}], live: undefined}}),
    session: atom({
      id: 's1',
      model: {provider: 'anthropic', modelId: 'claude-sonnet-4-5'},
      contextWindow: {used: 12_000, size: 200_000, provider: 'anthropic', modelId: 'claude-sonnet-4-5'},
    }),
    models: atom([]),
    cliStatus: atom(null),
    compaction: atom(undefined),
    usage: atom(undefined),
    skills: atom([]),
  };
  const host = browser.document.createElement('div');
  browser.document.body.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  const richBreakdown = {
    ...est,
    estimated: false,
    topItems: [
      {category: 'conversation', label: 'browser_act', tokens: 2400},
      {category: 'conversation', label: 'browser_act', tokens: 2300},
      {category: 'skills', label: 'Skills', tokens: 3300},
    ],
  };
  act(() => {
    root.render(createElement(ContextInspector, {
      chat: fakeChat as never,
      initialBreakdown: richBreakdown,
      onClose: () => {},
    }));
  });
  const nonZeroCount = est.categories.filter(c => c.tokens > 0).length;
  assert.equal(host.querySelectorAll('.context-inspector__cat').length, nonZeroCount, 'zero-token categories are omitted');
  assert.equal(host.querySelector('.context-inspector__title')?.textContent, '1%');
  assert.match(host.textContent ?? '', /12,000/);
  assert.equal(host.querySelector('button[aria-label="Close"]'), null, 'no redundant close button in header');
  assert.equal(host.querySelector('button[aria-label="Refresh breakdown"]'), null, 'no redundant refresh button in header');
  assert.equal(host.querySelector('.context-inspector__top-items'), null, 'heaviest items tucked behind Details by default');

  const detailsBtn = host.querySelector('.context-inspector__disclosure') as unknown as HTMLButtonElement | null;
  assert.ok(detailsBtn);
  act(() => detailsBtn.click());
  const topRows = [...host.querySelectorAll('.context-inspector__top-item')];
  assert.equal(topRows.length, 2, 'duplicate browser_act rows deduplicated');
  assert.ok(topRows[0]?.textContent?.includes('×2'));
  assert.ok(host.querySelector('.context-inspector__export')?.textContent?.includes('Export JSON'));

  act(() => root.unmount());
  host.remove();
});

test('Context Inspector helpers: honest cache hit, countdowns, low-limit dots and schemas grouped by server', () => {
  const cache = {lastCacheRead: 8_000, lastCacheWrite: 2_000, ttlMs: 300_000, expiresAt: null, routeBehavior: 'anthropic', warmEligible: true, preExpiryCompactDue: false};
  assert.deepEqual(cacheStats(cache, 10_000), {read: 8_000, write: 2_000, hitPercent: 80});
  assert.equal(cacheStats(cache, 0)?.hitPercent, 80, 'read of what the cache handled when the context total is unknown');
  assert.equal(cacheStats({...cache, lastCacheRead: 50_000}, 10_000)?.hitPercent, 100, 'clamped');
  assert.equal(cacheStats({...cache, lastCacheRead: 0, lastCacheWrite: 0}, 10_000), undefined);
  assert.deepEqual([formatCountdown(42_000), formatCountdown(245_000), formatCountdown(3_845_000), formatCountdown(-5)], ['42s', '4:05', '1:04:05', '0s']);
  assert.deepEqual([limitDot(900, 1000), limitDot(150, 1000), limitDot(40, 1000), limitDot(undefined, 1000)], [undefined, 'amber', 'red', undefined]);
  assert.deepEqual(groupSchemas([{name: 'read_file', tokens: 300}, {name: 'search', tokens: 900, server: 'github'}, {name: 'issue', tokens: 200, server: 'github'}, {name: 'bash', tokens: 500}]).map(group => [group.server, group.tokens, group.items.map(item => item.name)]), [
    ['github', 1_100, ['search', 'issue']],
    [undefined, 800, ['bash', 'read_file']],
  ]);
});

test('ContextInspector shows the prompt cache with a live TTL, API rate limits, tool schemas, and opens the last payload over the popover', async () => {
  const atom = <T,>(value: T) => ({subscribe: () => () => {}, get: () => value});
  const fakeChat = {
    transcript: atom({stream: {messages: [], live: undefined}}),
    session: atom({id: 's1', model: {provider: 'anthropic', modelId: 'claude-sonnet-4-5'}}),
    models: atom([]), cliStatus: atom(null), compaction: atom(undefined), usage: atom(undefined), skills: atom([]),
  };
  const now = Date.now();
  const breakdown = {
    sessionId: 's1', provider: 'anthropic', modelId: 'claude-sonnet-4-5', totalUsed: 10_000, contextWindow: 200_000, windowSource: 'catalog' as const,
    autoCompactThreshold: null, estimated: false, categories: [{id: 'conversation' as const, label: 'Conversation', tokens: 10_000, share: 1}], topItems: [], capturedAt: now,
    cache: {lastCacheRead: 8_000, lastCacheWrite: 2_000, ttlMs: 300_000, expiresAt: now + 65_000, routeBehavior: 'anthropic', warmEligible: true, preExpiryCompactDue: false},
    rateLimits: {requestsRemaining: 40, requestsLimit: 1_000, tokensRemaining: 500_000, tokensLimit: 1_000_000, tokensResetAt: now + 30_000},
    schemaSource: 'last-request' as const,
    schemas: [{name: 'read_file', tokens: 300}, {name: 'search', tokens: 900, server: 'github'}, {name: 'issue', tokens: 200, server: 'github'}],
  };
  const queries: string[] = [];
  const daemon = {query: async (procedure: string) => {
    queries.push(procedure);
    return {available: true, capturedAt: now, model: {provider: 'openai', modelId: 'gpt-6'}, totalBytes: 2048, truncated: true,
      systemPrompt: 'You are Aux.\nBe brief.', previousSystemPrompt: 'You are Aux.\nBe thorough.', tools: [{name: 'read_file', parameters: {}}], messages: [{role: 'user', content: 'hi'}], options: {serviceTier: 'priority'}};
  }};
  let outerEscapes = 0;
  const host = browser.document.createElement('div');
  browser.document.body.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  act(() => root.render(createElement('div', {onKeyDown: (event: KeyboardEvent) => void (event.key === 'Escape' && outerEscapes++)},
    createElement(ChatQoLContext, {value: {daemon: daemon as never, accountId: 1}}, createElement(ContextInspector, {chat: fakeChat as never, initialBreakdown: breakdown, onClose: () => {}})))));
  try {
    const text = host.textContent ?? '';
    assert.match(text, /Prompt cache80% · 8K read · 2K write/);
    assert.match(text, /Cache TTL1:0[45]/);
    assert.match(text, /API requests40 \/ 1,000/);
    assert.match(text, /API tokens500K \/ 1M · (29|30)s/);
    const dots = [...host.querySelectorAll('.context-meter__dot')].map(dot => dot.getAttribute('data-level'));
    assert.deepEqual(dots, ['red'], 'only the nearly spent limit has a dot');

    act(() => (host.querySelector('.context-inspector__disclosure') as unknown as HTMLButtonElement).click());
    assert.match(host.querySelector('.context-inspector__schemas-head')?.textContent ?? '', /Tool & MCP schemas \(3\)1.4K/);
    assert.deepEqual([...host.querySelectorAll('.context-inspector__schema-server .context-inspector__item-label')].map(label => label.textContent), ['github', 'Built-in tools']);
    const inspect = [...host.querySelectorAll('button')].find(button => button.textContent === 'Inspect last payload') as unknown as HTMLButtonElement;
    assert.ok(inspect?.querySelector('svg.lucide-code-xml, svg.lucide-code-2, svg'));
    await act(async () => inspect.click());
    assert.deepEqual(queries, ['sessions.lastPayload']);
    const dialog = host.querySelector('dialog.raw-payload')!;
    assert.ok(dialog.hasAttribute('open'));
    assert.match(dialog.querySelector('.raw-payload__meta')?.textContent ?? '', /openai\/gpt-6 · .* · 2(\.0)? KB · Truncated/);
    assert.deepEqual([...dialog.querySelectorAll(':scope .raw-payload__body > .raw-payload__fold > summary')].map(summary => summary.textContent), ['System prompt22 characters · 2 lines', 'Tools1', 'Messages1', 'Options1']);

    dialog.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
    assert.equal(outerEscapes, 0, 'Escape in the dialog does not reach the popover');
    await act(async () => void dialog.dispatchEvent(new browser.Event('cancel', {cancelable: true})));
    assert.ok(!dialog.hasAttribute('open'), 'Escape (the cancel it makes) closes the dialog');
    assert.ok(host.querySelector('.context-inspector'), 'the inspector stays open');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test('ContextInspector never renders NaN for a missing auto-compact threshold or a partial cache', () => {
  assert.equal(cacheStats({} as never, 10_000), undefined);
  assert.deepEqual(cacheStats({lastCacheRead: 4_000} as never, 0), {read: 4_000, write: 0, hitPercent: 100});
  const atom = <T,>(value: T) => ({subscribe: () => () => {}, get: () => value});
  const fakeChat = {
    transcript: atom({stream: {messages: [], live: undefined}}),
    session: atom({id: 's1', model: {provider: 'anthropic', modelId: 'claude-sonnet-4-5'}}),
    models: atom([]), cliStatus: atom(null), compaction: atom(undefined), usage: atom(undefined), skills: atom([]),
  };
  const breakdown = {
    sessionId: 's1', provider: 'anthropic', modelId: 'claude-sonnet-4-5', totalUsed: 10_000, contextWindow: 200_000, windowSource: 'catalog' as const,
    autoCompactThreshold: undefined, estimated: false, categories: [{id: 'conversation' as const, label: 'Conversation', tokens: 10_000, share: 1}], topItems: [],
    capturedAt: Date.now(), cache: {},
  } as never;
  const host = browser.document.createElement('div');
  browser.document.body.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  act(() => root.render(createElement(ContextInspector, {chat: fakeChat as never, initialBreakdown: breakdown, onClose: () => {}})));
  try {
    assert.doesNotMatch(host.textContent ?? '', /NaN/);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test('RawPayloadDialog diffs the system prompt against the previous turn and says when nothing was captured', async () => {
  assert.deepEqual(diffLines('a\nb\nc', 'a\nB\nc\nd'), [
    {op: 'same', text: 'a'}, {op: 'del', text: 'b'}, {op: 'add', text: 'B'}, {op: 'same', text: 'c'}, {op: 'add', text: 'd'},
  ]);
  const host = browser.document.createElement('div');
  browser.document.body.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  const open = (query: () => Promise<unknown>) => act(async () => root.render(createElement(RawPayloadDialog, {daemon: {query} as never, accountId: 1, sessionId: 's1', isOpen: true, onClose: () => {}})));
  const toggle = (found: unknown) => act(() => {
    const details = found as HTMLDetailsElement;
    details.open = true;
    details.dispatchEvent(new browser.Event('toggle') as unknown as Event);
  });
  try {
    await open(async () => ({available: true, systemPrompt: 'You are Aux.\nBe brief.', previousSystemPrompt: 'You are Aux.\nBe thorough.'}));
    toggle(host.querySelector('.raw-payload__fold')!);
    assert.equal(host.querySelector('.raw-payload__code')?.textContent, 'You are Aux.\nBe brief.');
    const diffSwitch = host.querySelector('.raw-payload__toggle input') as unknown as HTMLInputElement;
    assert.match(host.querySelector('.raw-payload__toggle')?.textContent ?? '', /Show diff from previous turn/);
    act(() => diffSwitch.click());
    assert.deepEqual([...host.querySelectorAll('.raw-payload__diff [data-op]')].map(line => [line.getAttribute('data-op'), line.textContent]), [
      ['same', '  You are Aux.'], ['del', '- Be thorough.'], ['add', '+ Be brief.'],
    ]);

    await open(async () => ({available: false}));
    assert.equal(host.querySelector('.raw-payload__state')?.textContent, 'No payload captured yet for this chat.');
    await act(async () => root.render(createElement('div')));
    await open(async () => { throw new DaemonError('No procedure found on path "sessions.lastPayload"', 404, 'NOT_FOUND'); });
    assert.match(host.querySelector('.raw-payload__state')?.textContent ?? '', /can’t show request payloads/);
    await act(async () => root.render(createElement('div')));
    await open(async () => { throw new Error('offline'); });
    assert.ok([...host.querySelectorAll('.raw-payload__state button')].some(button => button.textContent === 'Retry'));
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test('ShortcutSheet renders sections and dismisses on Escape', () => {
  let closed = false;
  const host = browser.document.createElement('div');
  browser.document.body.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  act(() => {
    root.render(createElement(ShortcutSheet, {isOpen: true, onClose: () => { closed = true; }}));
  });
  // Composer, Chat and Coding (the keymap's, at their defaults), Conversation & View, Voice, Chats triage.
  assert.equal(browser.document.querySelectorAll('.shortcut-sheet__group').length, 6);
  assert.ok(browser.document.body.textContent?.includes('Commit'));
  const doneBtn = ([...browser.document.querySelectorAll('button')] as unknown as HTMLButtonElement[]).find(b => b.textContent === 'Done');
  assert.ok(doneBtn);
  act(() => doneBtn.click());
  assert.equal(closed, true);
  act(() => root.unmount());
  host.remove();
});

test('DictateButton hold release fires over window pointerup even while starting, and DictationView stops immediately on pre-mount release', async () => {
  let started = 0;
  let released = 0;
  const host = browser.document.createElement('div');
  browser.document.body.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  act(() => {
    root.render(createElement(DictateButton, {
      isFilled: true,
      isDisabled: false,
      isBusy: false,
      mode: 'hold',
      onStart: () => {
        started += 1;
        root.render(createElement(DictateButton, {
          isFilled: true,
          isDisabled: false,
          isBusy: true,
          mode: 'hold',
          onStart: () => { started += 1; },
          onHoldRelease: () => { released += 1; },
        }));
      },
      onHoldRelease: () => { released += 1; },
    }));
  });
  const btn = host.querySelector('button.composer-dictate') as unknown as HTMLButtonElement;
  assert.ok(btn);
  act(() => {
    btn.dispatchEvent(new browser.PointerEvent('pointerdown', {bubbles: true, pointerId: 1}) as unknown as Event);
  });
  assert.equal(started, 1);
  assert.equal(btn.getAttribute('aria-busy'), 'true');
  act(() => {
    browser.window.dispatchEvent(new browser.PointerEvent('pointerup', {bubbles: true, pointerId: 1}));
  });
  assert.equal(released, 1, 'window pointerup delivers hold release while starting');

  // Verify release invokes the LATEST onHoldRelease closure even when start resolves BEFORE pointerup.
  const latestEvents: string[] = [];
  let currentPhase: 'idle' | 'active' = 'idle';
  act(() => {
    root.render(createElement(DictateButton, {
      isFilled: true,
      isDisabled: false,
      isBusy: false,
      mode: 'hold',
      onStart: () => {
        currentPhase = 'active';
        const phaseSnapshot = currentPhase;
        root.render(createElement(DictateButton, {
          isFilled: true,
          isDisabled: true,
          isBusy: false,
          mode: 'hold',
          onStart: () => {},
          onHoldRelease: () => latestEvents.push(phaseSnapshot),
        }));
      },
      onHoldRelease: () => latestEvents.push('stale-idle'),
    }));
  });
  const btn2 = host.querySelector('button.composer-dictate') as unknown as HTMLButtonElement;
  act(() => {
    btn2.dispatchEvent(new browser.PointerEvent('pointerdown', {bubbles: true, pointerId: 2}) as unknown as Event);
  });
  assert.equal(btn2.disabled, true, 'button becomes disabled once recording starts');
  act(() => {
    browser.window.dispatchEvent(new browser.PointerEvent('pointerup', {bubbles: true, pointerId: 2}));
  });
  assert.deepEqual(latestEvents, ['active'], 'window pointerup invokes latest post-start onHoldRelease closure');

  // Verify DictationView honors stopImmediately when release happened before mount.
  const heardTexts: string[] = [];
  let doneCount = 0;
  let stopCalls = 0;
  try {
    act(() => {
      root.render(createElement(DictationView, {
        key: 'immediate',
        api: {
          start: async () => {},
          progress: async () => ({listening: true, level: 0.2}),
          stop: async () => ((stopCalls += 1), {text: 'Um, ship it'}),
        },
        stopImmediately: true,
        engineLabel: 'Parakeet v3',
        onText: text => heardTexts.push(text),
        onDone: () => { doneCount += 1; },
        onFailure: () => {},
      }));
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(stopCalls, 1);
    assert.deepEqual(heardTexts, ['Ship it']);
    assert.equal(doneCount, 1);

    // Verify DictationView keeps the recording and shows Try again when a custom/local endpoint fails.
    let retryCalls = 0;
    let retryDone = 0;
    const retryTexts: string[] = [];
    act(() => {
      root.render(createElement(DictationView, {
        key: 'retry',
        api: {
          start: async () => {},
          progress: async () => ({listening: true, level: 0.2}),
          stop: async () => { throw new Error('401 from api.example.com: the key was refused.'); },
          retry: async () => ((retryCalls += 1), {text: 'Recovered recording'}),
          discard: () => {},
        },
        stopImmediately: true,
        engineLabel: 'api.example.com',
        onText: text => retryTexts.push(text),
        onDone: () => { retryDone += 1; },
        onFailure: () => { throw new Error('should retain recording instead of dropping'); },
      }));
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(retryDone, 0, 'recording stays open on custom endpoint failure');
    assert.ok(host.textContent?.includes('401 from api.example.com: the key was refused.'));
    const discardBtn = host.querySelector('button[aria-label="Discard recording"]');
    assert.ok(discardBtn, 'error bar close button uses Discard recording label');
    const retryBtn = ([...host.querySelectorAll('button')] as unknown as HTMLButtonElement[]).find(b => b.textContent === 'Try again');
    assert.ok(retryBtn);
    assert.ok(retryBtn.className.includes('kit-button--sm'), 'Try again matches 28px height of Discard button');
    await act(async () => {
      retryBtn.click();
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    assert.equal(retryCalls, 1);
    assert.deepEqual(retryTexts, ['Recovered recording']);
    assert.equal(retryDone, 1);

    // Verify DictationSettingsPopover uses 28px icon-sm trigger and shows the Transcription engine row linking to Voice › Dictation.
    const modeUpdates: string[] = [];
    let openedVoiceSettings = 0;
    act(() => {
      root.render(createElement(DictationSettingsPopover, {
        prefs: {mode: 'auto', stripFillers: true, applyCorrections: true, preferLocalWhisper: true, preferredMicIds: []},
        engineLabel: 'Parakeet v3',
        onOpenVoiceSettings: () => { openedVoiceSettings += 1; },
        forcedOpen: true,
        onChange: next => modeUpdates.push(next.mode),
      }));
    });
    const trigger = host.querySelector('button[aria-label="Dictation settings"]');
    assert.ok(trigger?.className.includes('kit-button--icon-sm'), 'trigger matches adjacent 28px dictation buttons');
    assert.ok(!host.textContent?.includes('Local Whisper'), 'Local Whisper switch replaced by Transcription engine row');
    const engineRow = host.querySelector('.dictation-settings__engine-row') as unknown as HTMLButtonElement | null;
    assert.ok(engineRow?.textContent?.includes('Transcription'));
    assert.ok(engineRow?.textContent?.includes('Parakeet v3'));
    act(() => engineRow?.click());
    assert.equal(openedVoiceSettings, 1);
    const holdRadio = ([...host.querySelectorAll('button[role="radio"]')] as unknown as HTMLButtonElement[]).find(b => b.textContent === 'Hold');
    assert.ok(holdRadio);
    act(() => holdRadio.click());
    assert.deepEqual(modeUpdates, ['hold']);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test('Diagnostics formatting helpers format bytes and uptime cleanly', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(128 * 1024 * 1024), '128.0 MB');
  assert.equal(formatUptime(42), '42s');
  assert.equal(formatUptime(125), '2m 5s');
  assert.equal(formatUptime(7320), '2h 2m');
});

test('ContextInspector sums the message controls and Clear unpins and includes each one; with none it shows no row', () => {
  const atom = <T,>(value: T) => ({subscribe: () => () => {}, get: () => value});
  const changes: unknown[] = [];
  const fakeChat = (toolState: unknown) => ({
    transcript: atom({stream: {messages: [], live: undefined}}),
    session: atom({id: 's1', model: {provider: 'anthropic', modelId: 'claude-sonnet-4-5'}, toolState}),
    models: atom([]), cliStatus: atom(null), compaction: atom(undefined), usage: atom(undefined), skills: atom([]),
    setMessageControl: async (change: unknown) => void changes.push(change),
  });
  const breakdown = (messageControls?: {pinned: string[]; excluded: string[]}) => ({
    sessionId: 's1', provider: 'anthropic', modelId: 'claude-sonnet-4-5', totalUsed: 10_000, contextWindow: 200_000, windowSource: 'catalog' as const,
    autoCompactThreshold: null, estimated: false, categories: [{id: 'conversation' as const, label: 'Conversation', tokens: 10_000, share: 1}], topItems: [], capturedAt: Date.now(),
    ...(messageControls ? {messageControls} : {}),
  });
  const host = browser.document.createElement('div');
  browser.document.body.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  const render = (chat: object, given: object) => act(() => root.render(createElement(ContextInspector, {chat: chat as never, initialBreakdown: given as never, onClose: () => {}})));
  const row = () => host.querySelector('.context-inspector__controls');
  try {
    render(fakeChat(undefined), breakdown({pinned: ['user:1', 'assistant:2'], excluded: ['user:3']}));
    assert.equal(row()?.textContent, 'Message controls2 pinned · 1 excludedClear');
    act(() => (row()!.querySelector('button') as unknown as HTMLButtonElement).click());
    assert.deepEqual(changes, [{messageKey: 'user:1', pinned: false}, {messageKey: 'assistant:2', pinned: false}, {messageKey: 'user:3', excluded: false}]);

    render(fakeChat({messageControls: {pinned: [], excluded: ['ts:4']}}), breakdown());
    assert.equal(row()?.textContent, 'Message controls1 excludedClear', 'the chat’s own controls when the daemon gives none');

    render(fakeChat({messageControls: {pinned: ['user:1']}}), breakdown({pinned: [], excluded: []}));
    assert.equal(row(), null);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
