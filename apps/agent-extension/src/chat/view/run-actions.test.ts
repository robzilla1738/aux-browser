// The actions under a finished run: Copy, the memory card with a row per memory and the day's page, and the time.
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {slice} from '../../platform/slice.ts';
import type {UsageLimit} from '../error-kind.ts';
import type {RowActions} from './row-actions.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'matchMedia'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

let vite: ViteDevServer;
let act: typeof import('react').act;
let draw: (actions: Partial<RowActions>) => Promise<void>;
let drawError: (actions: import('./row-actions.ts').ErrorActions | undefined, error: {message: string; stopReason?: string; provider?: string; diagnostics?: unknown; failure?: unknown}) => Promise<void>;
let unmount = () => {};
const ROW = {type: 'assistant-activity' as const, key: 'agent-run/a', runId: 'a', items: [{kind: 'content' as const, key: 'c', text: 'Done.'}], isStreaming: false, sources: {}, timestamp: Date.UTC(2026, 10, 13, 15, 40)};

// Set up as the file loads: node:test counts a top-level before() against the first test's timeout.
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  // Markdown.tsx loads the renderer lazily: loaded here, a test's first answer does not wait on its transform.
  await vite.ssrLoadModule('/src/chat/view/MarkdownRenderer.tsx');
  const {RunRow} = (await vite.ssrLoadModule('/src/chat/view/Run.tsx')) as typeof import('./Run.tsx');
  const {RowActionsContext, ErrorActionsContext} = (await vite.ssrLoadModule('/src/chat/view/row-actions.ts')) as typeof import('./row-actions.ts');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  const root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
  unmount = () => act(() => root.unmount());
  const base = {editMessage: async () => {}, rewind: async () => {}};
  drawError = async (actions, error) => {
    const row = {...ROW, items: [...ROW.items, {kind: 'error' as const, key: 'e', stopReason: 'error', provider: undefined, diagnostics: undefined, failure: undefined, ...error}]};
    await act(async () => root.render(react.createElement(ErrorActionsContext, {value: actions}, react.createElement(RunRow, {row}))));
  };
  draw = async actions => act(async () => root.render(react.createElement(RowActionsContext, {value: {...base, ...actions}}, react.createElement(RunRow, {row: ROW}))));
}
after(() => (unmount(), vite.close()));

const button = (label: string) => browser.document.querySelector(`[aria-label="${label}"]`) as unknown as HTMLButtonElement | null;

test('finished messages offer Copy and keep their time without chat-splitting controls', async () => {
  await draw({openChat() {}, rowIndex: {ids: {[`assistant:${ROW.timestamp}`]: '57'}, runs: []}});
  assert.ok(button('Copy'));
  assert.equal(browser.document.querySelector('.chat-run__time'), null);
  await act(async () => button('Message details')!.click());
  assert.ok(button('Copy'));
  assert.equal(button('Branch'), null);
  assert.equal(button('Fork'), null);
  assert.ok(browser.document.querySelector('.chat-run__time')?.getAttribute('datetime')?.startsWith('2026-11-13T15:40'));
});

test('the memory card: a press holds it open with its header, a row per memory and the day’s page, which opens its memory page', async () => {
  const went: string[] = [];
  const memory = (summary: string) => ({openSettings: (to: string) => void went.push(to), rowIndex: {ids: {[`assistant:${ROW.timestamp}`]: '57'}, runs: [{id: 1, jsonlReadOffset: 0, jsonlReadSize: 100, memoryExtraction: {summary, files: ['episodic/2026-12-02.md']}}]}});
  await draw(memory('Saved 2 memories: Alex Rivera liked RSI hook; Aux 757 launcher shipped'));
  if (button('Message details')?.getAttribute('aria-expanded') === 'false') await act(async () => button('Message details')!.click());
  const mark = button('Saved 2 memories')!;
  assert.equal(mark.getAttribute('aria-haspopup'), 'dialog');
  const card = browser.document.getElementById(mark.getAttribute('popovertarget')!)!;
  assert.deepEqual([card.getAttribute('popover'), card.getAttribute('role'), card.querySelector('h2')?.textContent], ['hint', 'dialog', 'Saved 2 memories']);
  assert.deepEqual([...card.querySelectorAll('.chat-memory__item')].map(row => [row.textContent, row.getAttribute('title')]), [['Alex Rivera liked RSI hook', 'Alex Rivera liked RSI hook'], ['Aux 757 launcher shipped', 'Aux 757 launcher shipped']]);
  await act(async () => mark.click());
  assert.equal(mark.getAttribute('aria-expanded'), 'true', 'held open');
  await act(async () => (card.querySelector('.chat-memory__file') as unknown as HTMLButtonElement).click());
  assert.deepEqual(went, ['memories/files?path=episodic%2F2026-12-02.md']);
  await draw(memory('Remembered the trip.'));
  assert.equal(browser.document.querySelector('.chat-memory h2')?.textContent, 'Memory updated', 'a summary of another shape is its one row');
  assert.equal(browser.document.querySelector('.chat-memory__item')?.textContent, 'Remembered the trip.');
});

test('the error box by kind: Retry or Try again where the transcript is live, Details for a rate limit, Open Models for credits, none read-only or for a full disk', async () => {
  let asked = 0;
  let opened = 0;
  const live = {retry: () => void asked++, models: {href: 'main.html#/u/4/settings/models', open: () => void opened++}};
  const labels = () => [...browser.document.querySelectorAll('.chat-error__buttons > *')].map(each => each.textContent);
  const title = () => browser.document.querySelector('.chat-error__title')?.textContent;
  await drawError(live, {message: 'Service Unavailable (503)', provider: 'openai'});
  assert.deepEqual([title(), labels()], ['Unable to connect OpenAI server', ['Details', 'Try again']]);
  await act(async () => (browser.document.querySelector('.chat-error__buttons > button') as unknown as HTMLButtonElement).click());
  assert.equal(browser.document.querySelector('.chat-error__details')?.textContent, 'Service Unavailable (503)');
  await act(async () => ([...browser.document.querySelectorAll('.chat-error__buttons > button')].at(-1) as unknown as HTMLButtonElement).click());
  assert.equal(asked, 1);
  await drawError(live, {message: 'Request was aborted', stopReason: 'aborted'});
  assert.deepEqual([title(), labels()], ['Task was aborted', ['Retry']]);
  await drawError(live, {message: 'API error (402): no credits left', provider: 'xai-grok-oauth'});
  assert.deepEqual([title(), labels()], ['Grok requires credits or a subscription', ['Details', 'Open Models', 'Try again']]);
  await act(async () => (browser.document.querySelector('.chat-error__buttons > a') as unknown as HTMLElement).dispatchEvent(new browser.MouseEvent('click', {bubbles: true, cancelable: true, button: 0}) as unknown as Event));
  assert.equal(opened, 1);
  await drawError(undefined, {message: 'Something odd happened'});
  assert.deepEqual(labels(), [], 'a read-only transcript shows the box without buttons');
  await drawError(live, {message: 'SqliteError: database or disk is full'});
  assert.deepEqual([title(), labels()], ['Your disk is full', ['Details']]);
});

test('a usage limit the daemon can continue: Resume at reset arms it, and once armed the box says when and offers Cancel', async () => {
  const resetAt = new Date(Date.now() + 3_600_000).toISOString();
  const limit = slice<UsageLimit | null>({resetAt, armed: false});
  const done: string[] = [];
  const resume = {limit, arm: async () => void (done.push('arm'), limit.set({resetAt, armed: true})), cancel: async () => void done.push('cancel')};
  const labels = () => [...browser.document.querySelectorAll('.chat-error__buttons > button')].map(each => each.textContent);
  await drawError({retry() {}, resume}, {message: 'Claude AI usage limit reached', provider: 'claude-code', failure: {class: 'usage_limit', retryable: true, resetAt}});
  assert.deepEqual(labels(), ['Details', 'Resume at reset']);
  await act(async () => ([...browser.document.querySelectorAll('.chat-error__buttons > button')].at(-1) as unknown as HTMLButtonElement).click());
  assert.deepEqual([done, labels()], [['arm'], ['Details', 'Cancel']]);
  assert.match(browser.document.querySelector('.chat-error__description')?.textContent ?? '', /^This chat will continue (today|tomorrow) at /);
});

test('an error from a provider the person added names it as they did, also once the models arrive after the box', async () => {
  const title = () => browser.document.querySelector('.chat-error__title')?.textContent;
  const provider = 'ollama-e72e73bf-dab7-4937-92f7-1acd45530c9d', available = slice<import('../composer/models.ts').AvailableModel[] | undefined>(undefined);
  await drawError({retry() {}, available}, {message: 'Connection error.', provider});
  assert.equal(title(), `There was an error in ${provider} server`, 'before the models are read there is only the id');
  await act(async () => available.set([{id: 'llama3', name: 'Llama 3', provider, providerName: 'Guest Ollama'}] as never));
  assert.equal(title(), 'There was an error in Guest Ollama server');
});
