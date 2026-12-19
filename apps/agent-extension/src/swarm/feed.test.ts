// The Feed's scroll box and its "{N} new" pill: the box is watched from the first render, even an empty one, and only
// posts the filters keep are counted.
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import type {FeedProps} from './Feed.tsx';
import type {SwarmDetail, SwarmMessage, SwarmRole} from './types.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'matchMedia', 'requestAnimationFrame', 'cancelAnimationFrame'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  addEventListener: browser.addEventListener.bind(browser),
  removeEventListener: browser.removeEventListener.bind(browser),
});

let vite: ViteDevServer;
let draw: (props: Partial<FeedProps>) => void;
let unmount = () => {};
let act: typeof import('react').act;
const scroller = browser.document.createElement('div');
scroller.setAttribute('data-swarm-scroller', '');
browser.document.body.append(scroller);


function member(name: string, role: SwarmRole): SwarmDetail['members'][number] {
  return {name, role, sessionId: name, state: 'working', wakeMode: 'mentions', model: null, channels: ['main'], workspace: {mode: 'inherit', path: '/tmp/p'}, addedBy: 'you', lastReadSeq: 0, lastPostSeq: null, waitSince: null, createdAt: '2026-12-10T10:00:00Z', killedAt: null, now: null};
}
const detail: SwarmDetail = {
  swarm: {swarmId: 's1', title: 'Board', coordinatorId: 'alice', cwd: '/tmp/p', status: 'working', head: 0, done: false, stopped: false, counts: {working: 2, waiting: 0, stopped: 0, killed: 0, total: 2}, createdAt: '2026-12-10T10:00:00Z', updatedAt: '2026-12-10T10:00:00Z', archivedAt: null, lastMessage: null},
  members: [member('alice', 'coordinator'), member('bob', 'worker')],
  channels: [{name: 'main', topic: '', creator: 'you', archived: false, subscribers: [], createdAt: '2026-12-10T10:00:00Z'}],
  graph: {edges: []},
  view: null,
};
const post = (seq: number, agent: string): SwarmMessage => ({seq, agent, text: `post ${seq}`, time: '2026-12-10T10:01:00Z', channel: 'main', kind: 'message', mentions: [], channelMentions: [], all: false});
const pill = () => browser.document.querySelector('.swarm-feed__latest')?.textContent ?? null;

{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  const {Feed} = (await vite.ssrLoadModule('/src/swarm/Feed.tsx')) as typeof import('./Feed.tsx');
  act = react.act;
  const root = createRoot(scroller.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
  const base: FeedProps = {
    detail, messages: [], hasEarlier: false, seenAtOpen: undefined, focus: undefined, onFocused() {}, now: Date.parse('2026-12-10T10:05:00Z'),
    async onEarlier() {}, onSeen() {}, onRef() {}, onMember() {}, onOpenChat() {}, member: '', onMemberFilter() {},
  };
  draw = props => act(() => root.render(react.createElement(Feed, {...base, ...props})));
  unmount = () => act(() => root.unmount());
}
after(() => (unmount(), vite.close()));

test('an empty feed watches its board box, and posts its member filter hides never count toward “new”', () => {
  draw({member: 'alice'});
  // The person scrolls the board's box away from the end while the feed is still empty.
  Object.defineProperties(scroller, {scrollHeight: {value: 2000, configurable: true}, clientHeight: {value: 400, configurable: true}, scrollTop: {get: () => 0, set() {}, configurable: true}});
  act(() => void scroller.dispatchEvent(new browser.Event('scroll')));

  draw({member: 'alice', messages: [post(1, 'alice'), post(2, 'bob'), post(3, 'bob'), post(4, 'alice')]});
  assert.equal(pill(), '2 new');

  // Changing the filter starts the count again.
  draw({member: '', messages: [post(1, 'alice'), post(2, 'bob'), post(3, 'bob'), post(4, 'alice')]});
  assert.equal(pill(), 'Jump to latest');
  draw({member: '', messages: [post(1, 'alice'), post(2, 'bob'), post(3, 'bob'), post(4, 'alice'), post(5, 'bob')]});
  assert.equal(pill(), '1 new');
});

test('the composer offers members on @, posts on Return to the channel shown, and keeps its words when the post fails', async () => {
  const posts: [string, string | undefined][] = [];
  let refusal: string | undefined = 'The daemon is away.';
  const onPost = async (text: string, channel: string | undefined) => { posts.push([text, channel]); if (refusal) throw new Error(refusal); };
  draw({onPost});
  const field = () => browser.document.querySelector('.swarm-composer textarea') as unknown as HTMLTextAreaElement;
  const type = (value: string) => act(() => {
    const element = field();
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')!.set!.call(element, value);
    element.setSelectionRange(value.length, value.length);
    element.dispatchEvent(new browser.Event('input', {bubbles: true}) as never);
  });
  const key = (name: string, shiftKey = false) => act(() => void field().dispatchEvent(new browser.KeyboardEvent('keydown', {key: name, shiftKey, bubbles: true, cancelable: true}) as never));
  const offered = () => [...browser.document.querySelectorAll('.swarm-composer__mentions [role="option"]')].map(option => option.textContent);

  type('ask @');
  assert.deepEqual(offered(), ['@allEveryone', 'alice', 'bob']);
  type('ask @b');
  assert.deepEqual(offered(), ['bob']);
  key('Enter');
  assert.equal(field().value, 'ask @bob ');
  assert.deepEqual(offered(), []);
  key('Enter', true);
  assert.deepEqual(posts, [], 'Shift-Return starts a line');

  await act(async () => key('Enter'));
  assert.deepEqual(posts, [['ask @bob', undefined]]);
  assert.equal(browser.document.querySelector('.swarm-composer [role="alert"]')?.textContent, 'The daemon is away.');
  assert.equal(field().value, 'ask @bob ', 'a failed post keeps its words');

  refusal = undefined;
  act(() => (browser.document.querySelector('.swarm-feed__channels [role="radio"]:nth-child(2)') as unknown as HTMLButtonElement).click());
  await act(async () => key('Enter'));
  assert.deepEqual(posts.at(-1), ['ask @bob', 'main']);
  assert.equal(field().value, '');
  assert.equal(browser.document.querySelector('.swarm-composer [role="alert"]'), null);

  draw({});
  assert.equal(browser.document.querySelector('.swarm-composer'), null, 'a board that takes no posts has no composer');
});
