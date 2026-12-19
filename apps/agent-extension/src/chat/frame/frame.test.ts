import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {encodeAssistantEvent} from '../../../../daemon/src/engine/wire.ts';
import type {AssistantDelta, Message} from '../messages.ts';
import {standInChat, type StandInOptions} from '../session/stand-in.ts';
import {assistant, call, framesOf, result, text, user} from '../testing.ts';
import type {ChatFrameProps} from './ChatFrame.tsx';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class {observe() {} disconnect() {}}});

let vite: ViteDevServer;
let act: typeof import('react').act;
let unmountLast = () => {};
let mount: (props: Omit<ChatFrameProps, 'onRowDrawn' | 'onListDrawn'>) => Promise<void>;
let drawn: string[] = [];
let listDraws = 0;

// Set up as the file loads: node:test counts a top-level before() against the first test's timeout.
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const {ChatFrame} = (await vite.ssrLoadModule('/src/chat/frame/ChatFrame.tsx')) as typeof import('./ChatFrame.tsx');
  // The transcript's Markdown is a lazy module: loaded here, where no test's 10 s runs, not under the first act() that
  // waits for it. Loaded by a drop's act(), it took that test past its 10 s on a loaded Mac.
  await vite.ssrLoadModule('/src/chat/view/MarkdownRenderer.tsx');
  await vite.ssrLoadModule('/src/chat/composer/view/Suspension.tsx');
  await vite.ssrLoadModule('/src/chat/composer/rich/RichField.tsx');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  let root: ReturnType<typeof createRoot> | undefined;
  const onRowDrawn = (key: string) => void drawn.push(key);
  const onListDrawn = () => void listDraws++;
  mount = async props => {
    if (root) act(() => root!.unmount());
    browser.document.body.innerHTML = '';
    root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
    await act(async () => root!.render(react.createElement(ChatFrame, {...props, onRowDrawn, onListDrawn})));
  };
  unmountLast = () => (root ? act(() => root!.unmount()) : undefined);
}
// A running chat's Mac view keeps asking while it is mounted.
after(() => (unmountLast(), vite.close()));

const history = (turns: number): Message[] => Array.from({length: turns}, (_, turn) => [user(turn * 10 + 1, `Question ${turn}`), assistant(turn * 10 + 2, [call(`c${turn}`, 'bash', {command: 'ls'}), text(`Answer ${turn}`)]), result(`c${turn}`, 'file.txt')]).flat();
const host = {newChat() {}};
const field = () => browser.document.querySelector('textarea.composer-field') as unknown as HTMLTextAreaElement;
const button = (label: string) => browser.document.querySelector(`button[aria-label="${label}"]`) as unknown as HTMLButtonElement | null;
/** The rows drawn while `change` runs, by key. */
const drawnBy = async (change: () => unknown) => {
  drawn = [];
  await act(async () => void (await change()));
  return drawn;
};
/** A keystroke as the browser delivers it: the field's value changes and an input event follows. */
function type(value: string) {
  const element = field();
  Object.getOwnPropertyDescriptor(browser.HTMLTextAreaElement.prototype, 'value')!.set!.call(element, value);
  element.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
}
async function open(given: StandInOptions) {
  const standIn = await standInChat(given);
  await mount({chat: standIn.chat, frame: 'panel', host});
  return standIn;
}

test('a keystroke draws neither the list nor any row of the transcript, in a long chat too', async () => {
  const {chat} = await open({messages: history(200)});
  assert.ok(browser.document.querySelectorAll('[data-role]').length > 0, 'the transcript is on screen');
  listDraws = 0;
  for (const typed of ['W', 'Wh', 'Why', 'Why?']) assert.deepEqual(await drawnBy(() => type(typed)), []);
  assert.deepEqual([field().value, chat.composer.get().input.text, listDraws], ['Why?', 'Why?', 0]);
});

test('a frame of the stream draws its own row and the composer keeps its text', async () => {
  const {frames} = await open({messages: history(3)});
  await drawnBy(() => type('Half a thought'));
  const rows = await drawnBy(() => frames(framesOf('live', [{type: 'agent_start'}, {type: 'message_end', message: user(901, 'One more')}])));
  assert.deepEqual([rows, field().value], [['user:901'], 'Half a thought']);
});

test('a streamed delta draws neither the frame nor the composer, though the transcript has sub-agents to show', async () => {
  const {chat, frames} = await open({messages: history(2)});
  await mount({chat, frame: 'panel', host: {...host, subagents: {previews: async () => [], liveToolCalls: async () => []}}});
  await drawnBy(() => frames(framesOf('live', [{type: 'agent_start'}, {type: 'message_start', message: assistant(901, [])}, {type: 'message_update', assistantMessageEvent: {type: 'text_start', contentIndex: 0}}])));
  // Neither slice changes on a delta, so nothing but a draw reads it then: the chat's choices are read by the frame (and
  // the composer) each time it is drawn, the composer slice by the composer. Counting the reads counts the draws.
  const draws = {frame: 0, composer: 0};
  const choices = chat.choices.get, composer = chat.composer.get;
  chat.choices.get = () => (draws.frame++, choices());
  chat.composer.get = () => (draws.composer++, composer());
  for (const [seq, delta] of [[4, 'Thinking'], [5, ' it'], [6, ' over']] as const)
    await drawnBy(() => frames(framesOf('live', [{type: 'message_update', assistantMessageEvent: {type: 'text_delta', contentIndex: 0, delta}}], seq)));
  chat.choices.get = choices;
  chat.composer.get = composer;
  assert.deepEqual(draws, {frame: 0, composer: 0});
  assert.match(browser.document.body.textContent ?? '', /Thinking it over/);
});

test('⌘F finds in the chat that holds the focus, else in the first one shown; a hidden or out-of-reach one never', async () => {
  const {findsFor} = (await vite.ssrLoadModule('/src/chat/view/Conversation.tsx')) as typeof import('../view/Conversation.tsx');
  unmountLast();
  browser.document.body.innerHTML = `<section data-chat-region hidden><div class="chat-conversation" id="hidden"></div></section>
    <section data-chat-region><div class="chat-conversation" id="first"></div></section>
    <section data-chat-region><div class="chat-conversation" id="second"></div><button id="open">Open</button></section>`;
  const page = browser.document as unknown as Document;
  assert.equal(findsFor(page)?.id, 'first');
  (browser.document.getElementById('open') as unknown as HTMLButtonElement).focus();
  assert.equal(findsFor(page)?.id, 'second');
  // New Tab with its New chat away: nothing of Aux's finds, so ⌘F is the browser's.
  browser.document.body.innerHTML = '<section class="nt-new" inert><div class="chat-frame" data-chat-region><div class="chat-conversation"></div></div></section>';
  assert.equal(findsFor(page), undefined);
});

test('files dragged anywhere over the chat show where they go, and a drop there attaches them', async () => {
  const uploaded: unknown[] = [];
  const {chat} = await open({messages: history(1), replies: {'sessions.files.uploadAttachment': ({attachment}: {attachment: {name: string; mimeType: string}}) => (uploaded.push([attachment.name, attachment.mimeType]), {...attachment, path: 'attachments/notes.txt'})}});
  const list = () => browser.document.querySelector('.chat-list')! as unknown as Element, card = () => browser.document.querySelector('.composer-card')! as unknown as Element;
  const drag = (type: string, {files = [] as File[], target = list(), to = null as Element | null} = {}) => {
    const event = new browser.Event(type, {bubbles: true, cancelable: true});
    Object.defineProperties(event, {dataTransfer: {value: {types: ['Files'], files, items: [], dropEffect: 'none'}}, relatedTarget: {value: to}});
    act(() => void target.dispatchEvent(event as unknown as Event));
    return event as unknown as DragEvent;
  };
  const overlay = () => browser.document.querySelector('.composer-drop')?.textContent;
  drag('dragenter');
  drag('dragleave', {to: card()});
  assert.equal(overlay(), 'Drop files or folders anywhere in this chat to attach', 'moving onto another part of the chat keeps it');
  drag('dragleave', {target: card()});
  assert.equal(overlay(), undefined, 'leaving the chat ends it');
  drag('dragenter');
  await act(async () => void drag('drop', {files: [new File(['hello'], 'notes.txt', {type: 'text/plain'})]}));
  await act(() => new Promise(resolve => setTimeout(resolve, 0)));
  assert.deepEqual([overlay(), uploaded, chat.composer.get().attachments.map(each => each.path)], [undefined, [['notes.txt', 'text/plain']], ['attachments/notes.txt']]);
});

test('while a question waits, files dropped on the chat are refused, not left for the browser to open', async () => {
  const uploaded: unknown[] = [];
  await open({session: {status: 'suspended', suspension: {toolCallId: 'q1', kind: 'ask-user-question', request: {questions: [{question: 'Which city?', header: 'City', options: [{label: 'Lisbon'}]}]}}},
    replies: {'sessions.files.uploadAttachment': (input: unknown) => void uploaded.push(input)}});
  const zone = browser.document.querySelector('[data-chat-drop-zone]')! as unknown as Element;
  const drag = (type: string) => {
    const event = new browser.Event(type, {bubbles: true, cancelable: true});
    Object.defineProperty(event, 'dataTransfer', {value: {types: ['Files'], files: [new File(['x'], 'x.txt', {type: 'text/plain'})], items: [], dropEffect: 'copy'}});
    act(() => void zone.dispatchEvent(event as unknown as Event));
    return event as unknown as DragEvent;
  };
  drag('dragenter');
  const over = drag('dragover'), drop = drag('drop');
  await act(() => new Promise(resolve => setTimeout(resolve, 0)));
  assert.deepEqual([over.defaultPrevented, over.dataTransfer?.dropEffect, drop.defaultPrevented, browser.document.querySelector('.composer-drop'), uploaded], [true, 'none', true, null, []]);
});

test("a sent message's attachments fan out into every chip; a file opens as the chat's files do, a tab is a link to its page", async () => {
  const attachments = [
    {id: 'f1', type: 'file', name: 'a.txt', mimeType: 'text/plain', path: 'attachments/a.txt'},
    {id: 't1', type: 'tab', targetId: 'T1', name: 'Docs', url: 'https://docs.example/'},
    {id: 'd1', type: 'directory', name: 'src', path: '/repo/src'},
    {id: 'f2', type: 'file', name: 'd.pdf', mimeType: 'application/pdf', path: 'attachments/d.pdf'},
  ];
  const {chat} = await standInChat({messages: [{role: 'user-message-metadata', attachments, timestamp: 1}, user(2, 'See these'), assistant(3, [text('Seen')])]});
  const opened: string[] = [];
  await mount({chat, frame: 'panel', host: {...host, files: {open: (path: string) => void opened.push(path)} as unknown as NonNullable<ChatFrameProps['host']['files']>}});
  const names = () => [...browser.document.querySelectorAll('.chat-user .chip__name')].map(each => each.textContent);
  assert.deepEqual(names(), ['a.txt'], 'gathered, the summary chip shows its first attachment');
  assert.equal(browser.document.querySelectorAll('.chip-stack__back').length, 0, 'no tilted stacked card backs');
  assert.equal(browser.document.querySelector('.chip-summary__count')?.textContent, '+3', 'shows remaining attachment count');
  await act(async () => (browser.document.querySelector('.chip-summary') as unknown as HTMLButtonElement).click());
  assert.deepEqual(names(), ['a.txt', 'Docs', 'src', 'd.pdf']);
  await act(async () => (browser.document.querySelectorAll('.chip-fan button.chip')[1] as unknown as HTMLButtonElement).click());
  assert.deepEqual([opened, browser.document.querySelector('.chip-fan a.chip')?.getAttribute('href')], [['attachments/d.pdf'], 'https://docs.example/']);
  await act(async () => (browser.document.querySelector('.chip-fan [aria-expanded]') as unknown as HTMLButtonElement).click());
  assert.equal(browser.document.querySelector('.chip-fan'), null);
});

test('the context ring follows measured API usage on encoded streaming deltas before the assistant message ends', async () => {
  const {frames} = await open({
    messages: [user(1, 'Summarize')],
    session: {contextWindow: {provider: 'muse', modelId: 'ember', totalTokens: 100_000, usedTokens: 12_000, estimated: true}},
  });
  const label = () => browser.document.querySelector('.context-meter')?.getAttribute('aria-label');
  assert.equal(label(), 'Estimated 12% full');
  const latest = assistant(2, [], {provider: 'muse', model: 'ember'});
  const wireDelta = (data: {type: 'text_delta'; contentIndex: number; delta: string}, totalTokens: number) =>
    encodeAssistantEvent({...data, partial: {...latest, usage: {totalTokens}}} as Parameters<typeof encodeAssistantEvent>[0]) as AssistantDelta;
  const update = (assistantMessageEvent: AssistantDelta) => ({type: 'message_update' as const, assistantMessageEvent});
  await drawnBy(() => frames(framesOf('usage', [
    {type: 'agent_start'}, {type: 'message_start', message: latest}, update({type: 'text_start', contentIndex: 0}),
    update(wireDelta({type: 'text_delta', contentIndex: 0, delta: 'Measured'}, 30_000)),
  ])));
  assert.equal(label(), '30% Full');
  await drawnBy(() => frames(framesOf('usage', [update({type: 'text_delta', contentIndex: 0, delta: ' text'})], 5)));
  assert.equal(label(), '30% Full');
  await drawnBy(() => frames(framesOf('usage', [update(wireDelta({type: 'text_delta', contentIndex: 0, delta: '.'}, 42_000))], 6)));
  assert.equal(label(), '42% Full');
});

test('Send is offered with text and sends a prompt; a run with an empty field offers Stop', async () => {
  const {sent, chat} = await open({messages: history(1)});
  assert.equal(button('Send')?.disabled, true);
  await drawnBy(() => type('Hello'));
  const action = button('Send')!;
  assert.equal(action.disabled, false);
  await drawnBy(() => action.click());
  assert.deepEqual([sent.map(command => command.type), field().value, chat.chatState()], [['prompt'], '', 'running']);
  assert.equal(button('Stop'), action, 'Stop keeps the same primary control when the draft clears');
  await drawnBy(() => type('And'));
  assert.equal(button('Send'), action, 'typing during a run restores Send in the same control');
});

test('the frame names a new chat and an open one, and the panel offers the full view only for an open chat', async () => {
  const expand = {newChat() {}, openFullView() {}, close() {}};
  await mount({chat: (await standInChat({session: null})).chat, frame: 'panel', host: expand});
  assert.deepEqual([browser.document.querySelector('h1')?.textContent, button('Open full view'), field().placeholder], ['New Session', null, 'Message Aux, @ for context']);
  await mount({chat: (await standInChat({session: {title: 'Trip plan'}})).chat, frame: 'panel', host: expand});
  assert.deepEqual([browser.document.querySelector('h1')?.textContent, button('Open full view') !== null, field().placeholder], ['Trip plan', true, 'Reply, @ for context']);
});

test('the chat folder is the first panel header button and running servers sit over the composer in both frames', async () => {
  const react = await import('react');
  const folder = react.createElement('button', {className: 'app-folder-button'}, 'folder'), servers = react.createElement('ul', {className: 'app-servers'});
  await mount({chat: (await standInChat({session: {title: 'Site'}})).chat, frame: 'panel', host: {newChat() {}, openFullView() {}, close() {}, headerAside: folder, composerTop: servers}});
  const header = browser.document.querySelector('.chat-frame__header')!;
  assert.deepEqual([...header.children].map(child => child.className), ['chat-frame__title', 'chat-frame__buttons']);
  const buttons = header.querySelector('.chat-frame__buttons')!;
  assert.deepEqual([...buttons.children].map(child => child.getAttribute('aria-label') ?? child.className),
    ['app-folder-button', 'New session', 'Open full view', 'Close side panel']);
  const composer = browser.document.querySelector('.composer')!;
  assert.equal(composer.previousElementSibling?.className, 'app-servers', 'the servers line is right over the composer');
  await mount({chat: (await standInChat({session: {title: 'Site'}})).chat, frame: 'page', host: {newChat() {}, headerAside: folder, composerTop: servers}});
  assert.deepEqual([browser.document.querySelector('.app-folder-button'), browser.document.querySelector('.composer')?.previousElementSibling?.className], [null, 'app-servers']);
});

test('queued messages are listed, and a lost connection is said', async () => {
  const {connection} = await open({session: {status: 'running', queuedMessages: [user(50, 'Then the coast'), user(51, 'Then museums')]}});
  assert.deepEqual([...browser.document.querySelectorAll('.composer-queue__text')].map(item => item.textContent), ['Then the coast', 'Then museums']);
  await drawnBy(() => connection({status: 'reconnecting', since: 0}));
  assert.match(browser.document.querySelector('.chat-frame__status')?.textContent ?? '', /Connection interrupted/);
});

test('↑ in an empty field recalls the prompts sent in this chat, newest first; ↓ walks back to the draft', async () => {
  const {chat} = await open({messages: history(3)});
  const press = (key: string) => act(() => void field().dispatchEvent(new browser.KeyboardEvent('keydown', {key, bubbles: true, cancelable: true}) as unknown as Event));
  press('ArrowUp');
  assert.equal(chat.composer.get().input.text, 'Question 2');
  press('ArrowUp');
  assert.equal(chat.composer.get().input.text, 'Question 1');
  press('ArrowDown');
  press('ArrowDown');
  assert.equal(chat.composer.get().input.text, '');
});

test('a waiting chat shows its question in place of the input; picking an answer resolves it once', async () => {
  const answered: unknown[] = [];
  const {chat} = await open({
    session: {status: 'suspended', suspension: {toolCallId: 'q1', kind: 'ask-user-question', request: {questions: [{question: 'Which city?', header: 'City', options: [{label: 'Lisbon'}, {label: 'Porto'}]}]}}},
    replies: {'sessions.resolveSuspension': (input: unknown) => void answered.push(input)},
  });
  const card = () => browser.document.querySelector('[aria-label="Question"]');
  assert.deepEqual([card()?.querySelector('.suspension__question')?.textContent, field()], ['Which city?', null]);
  await act(async () => (card()!.querySelectorAll('[role="radio"]')[1] as unknown as HTMLButtonElement).click());
  assert.deepEqual(answered, [{accountId: 1, sessionId: 'chat1', toolCallId: 'q1', response: {answers: [{header: 'City', answer: 'Porto', selectedIndices: [1]}]}}]);
  assert.equal(chat.composer.get().answering, false);
});

test('an approval offers Allow and Deny; the remember box goes with the answer', async () => {
  const answered: unknown[] = [];
  await open({
    session: {status: 'suspended', suspension: {toolCallId: 'a1', kind: 'approval', request: {scope: {type: 'tool', tool: 'bash', args: {command: 'rm -rf build', title: 'Clean the build'}}}}},
    replies: {'sessions.resolveSuspension': (input: unknown) => void answered.push(input)},
  });
  const card = browser.document.querySelector('[aria-label="Approval"]')!;
  assert.match(card.textContent ?? '', /Allow Aux to do this action\?.*Run command.*rm -rf build.*Clean the build/s);
  assert.deepEqual([card.querySelector('.suspension__reason')?.textContent, card.querySelector('.suspension__detail')?.textContent], ['Clean the build', 'rm -rf build'], 'the title in words, only the command as typed');
  await act(async () => (card.querySelector('input[type="checkbox"]') as unknown as HTMLInputElement).click());
  await act(async () => (card.querySelectorAll('.suspension__option')[0] as unknown as HTMLButtonElement).click());
  assert.deepEqual((answered[0] as {response: unknown}).response, {verdict: 'allow', always: true});
});

// QA on 795 (N8): an approval card had no Stop, so Deny was the only way out of the turn.
test('a chat waiting on an approval offers Stop beside the card, which stops the turn and takes the card away', async () => {
  const stopped: unknown[] = [];
  await open({
    session: {status: 'suspended', suspension: {toolCallId: 'a1', kind: 'approval', request: {scope: {type: 'tool', tool: 'bash', args: {command: 'rm -rf build'}}}}},
    replies: {'sessions.interrupt': (input: unknown) => void stopped.push(input)},
  });
  const stop = browser.document.querySelector('.composer-waiting > button[aria-label="Stop"]') as unknown as HTMLButtonElement | null;
  assert.ok(stop && browser.document.querySelector('.composer-waiting > [aria-label="Approval"]'), 'Stop sits beside the card');
  await act(async () => stop.click());
  assert.equal(stopped.length, 1, 'Stop asks the daemon to stop the turn');
  assert.equal(browser.document.querySelector('[aria-label="Approval"]'), null, 'the stopped chat waits on nothing');
});

test('a command the sandbox refused: its reason is prose, apart from the command (the 712 card)', async () => {
  const reason = 'The sandbox refused part of this command (touch: /Users/a/Desktop/x.txt: Operation not permitted). Run it outside the sandbox, as Full access would?';
  await open({session: {status: 'suspended', suspension: {toolCallId: 'o1', kind: 'approval',
    request: {reason, scope: {type: 'tool', tool: 'bash', args: {command: 'touch ~/Desktop/x.txt', outsideSandbox: true}}}}}});
  const card = browser.document.querySelector('[aria-label="Approval"]')!;
  assert.equal(card.querySelector('p.suspension__reason')?.textContent, reason);
  assert.equal(card.querySelector('pre.suspension__detail')?.textContent, 'touch ~/Desktop/x.txt');
});

test('a one-time upload approval names its exact file and offers only this use', async () => {
  await open({session: {status: 'suspended', suspension: {toolCallId: 'upload', kind: 'approval',
    request: {once: true, scope: {type: 'file', mode: 'read', path: '/chosen/receipt.pdf'}}}}});
  const card = browser.document.querySelector('[aria-label="Approval"]')!;
  assert.equal(card.querySelector('.suspension__scope')?.textContent, 'Read file');
  assert.equal(card.querySelector('.suspension__detail')?.textContent, '/chosen/receipt.pdf');
  assert.equal(card.querySelector('input[type="checkbox"]'), null);
});

test('a site the request did not name offers "Do not ask again"; a Mac app is asked once and offers no grant', async () => {
  const site = {scope: {type: 'tool', tool: 'browser_open', args: {action: 'Open example.com', why: "the request didn't name this site", risk: 'scope'}}};
  await open({session: {status: 'suspended', suspension: {toolCallId: 'b1', kind: 'approval', request: site}}});
  assert.notEqual(browser.document.querySelector('[aria-label="Approval"] input[type="checkbox"]'), null);
  const app = {once: true, scope: {type: 'tool', tool: 'mac_open', args: {action: 'Work in Notes', why: 'Aux has not worked in this app in this chat yet', risk: 'scope'}}};
  await open({session: {status: 'suspended', suspension: {toolCallId: 'm1', kind: 'approval', request: app}}});
  assert.equal(browser.document.querySelector('[aria-label="Approval"] input[type="checkbox"]'), null);
});

test('a needs-you approval asks the person to take over: Done, Skip, or a reply; it offers no grant', async () => {
  const answered: unknown[] = [];
  await open({
    session: {status: 'suspended', suspension: {toolCallId: 'h1', kind: 'approval', request: {scope: {type: 'tool', tool: 'computer_handoff', args: {action: 'Sign in to example.com', why: 'it needs you to sign in', risk: 'needs-you'}}}}},
    replies: {'sessions.resolveSuspension': (input: unknown) => void answered.push(input)},
  });
  const card = browser.document.querySelector('[aria-label="Aux needs you"]')!;
  assert.deepEqual(
    [...card.querySelectorAll('.suspension__title, .suspension__action, .suspension__why, .suspension__label')].map(each => each.textContent),
    ['Aux needs you', 'Sign in to example.com', 'It needs you to sign in. Take over in its tab or the app, then choose Done.', 'Done, continue', 'Skip this step'],
  );
  assert.equal(card.querySelector('input[type="checkbox"]'), null);
  const reply = card.querySelector('input[aria-label="Reply to the agent"]') as unknown as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(reply), 'value')!.set!.call(reply, 'Use my work account');
    reply.dispatchEvent(new browser.window.Event('input', {bubbles: true}) as unknown as Event);
  });
  await act(async () => reply.dispatchEvent(new browser.window.KeyboardEvent('keydown', {key: 'Enter', bubbles: true}) as unknown as Event));
  assert.deepEqual((answered[0] as {response: unknown}).response, {verdict: 'deny', always: false, decision: 'reply', message: 'Use my work account'});
});

test('dictation: a reading rises quickly and falls slowly; the timer reads m:ss; Return keeps the words at the caret', async t => {
  // The view polls on an interval; on real time a render slower than the poll keeps act() from ever settling.
  t.mock.timers.enable({apis: ['setInterval']});
  const {eased, clock, DictationContext} = (await vite.ssrLoadModule('/src/chat/composer/view/Dictation.tsx')) as typeof import('../composer/view/Dictation.tsx');
  assert.deepEqual([eased(0, 1), eased(1, 0), clock(65_000), clock(0)], [0.55, 0.8, '1:05', '0:00']);
  const react = await import('react');
  const standIn = await standInChat({});
  standIn.chat.typed('Say');
  standIn.chat.readDictationVocabulary = async () => ['Cloudflare Workers', 'Atacama'];
  const calls: string[] = [];
  const api = {start: async (words?: readonly string[]) => void calls.push(`start ${words?.join(', ')}`), progress: async () => ({listening: true, level: 0.5, text: 'hello there'}), stop: async () => (calls.push('stop'), {text: ' hello there '})};
  const {ChatFrame} = (await vite.ssrLoadModule('/src/chat/frame/ChatFrame.tsx')) as typeof import('./ChatFrame.tsx');
  const {createRoot} = await import('react-dom/client');
  browser.document.body.innerHTML = '';
  const root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
  await act(async () => root.render(react.createElement(DictationContext, {value: api}, react.createElement(ChatFrame, {chat: standIn.chat, frame: 'panel', host}))));
  await act(async () => button('Dictate')!.click());
  await act(async () => t.mock.timers.tick(50));
  // Never surface raw uncleaned interim speech in the preview strip while recording; show calm status instead.
  assert.equal(browser.document.querySelector('.composer-dictation__words')?.textContent, 'Listening…');
  await act(async () => void browser.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true})));
  await act(async () => new Promise(resolve => setTimeout(resolve, 5)));
  assert.deepEqual([calls, standIn.chat.composer.get().input.text, browser.document.querySelector('.composer-dictation')], [['start Cloudflare Workers, Atacama', 'stop'], 'Say hello there', null]);
  act(() => root.unmount());
});

test('an empty composer with dictation shows the filled microphone and no Send; typing brings Send back', async () => {
  const {DictationContext} = (await vite.ssrLoadModule('/src/chat/composer/view/Dictation.tsx')) as typeof import('../composer/view/Dictation.tsx');
  const {ChatFrame} = (await vite.ssrLoadModule('/src/chat/frame/ChatFrame.tsx')) as typeof import('./ChatFrame.tsx');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  const standIn = await standInChat({});
  const api = {start: async () => {}, progress: async () => ({}), stop: async () => ({text: ''})};
  browser.document.body.innerHTML = '';
  const root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
  await act(async () => root.render(react.createElement(DictationContext, {value: api}, react.createElement(ChatFrame, {chat: standIn.chat, frame: 'page', host}))));
  await act(async () => new Promise(resolve => setTimeout(resolve, 5)));
  const shown = () => [button('Send') !== null, button('Dictate')?.className.includes('kit-button--default')];
  // The tab beside the chat, followed on its own, is not a draft.
  await act(async () => standIn.chat.followTab({id: 'tab', type: 'tab', name: 'Docs', url: 'https://example.com'} as never));
  const empty = shown();
  await act(async () => standIn.chat.typed('Hello'));
  assert.deepEqual([empty, shown()], [[false, true], [true, false]]);
  act(() => root.unmount());
});

test('Composer defers loading RichField while idle or auto-focused and preserves text, focus, and caret across upgrade', async () => {
  const {RichEditorContext} = (await vite.ssrLoadModule('/src/chat/composer/rich/context.ts')) as typeof import('../composer/rich/context.ts');
  const {ChatFrame} = (await vite.ssrLoadModule('/src/chat/frame/ChatFrame.tsx')) as typeof import('./ChatFrame.tsx');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  const standIn = await standInChat({});
  let loads = 0;
  let focused = 0;
  let createdText = '';
  const carets: number[] = [];
  let resolveRich!: (mod: {createRichEditor: (opts: {text: string}) => unknown}) => void;
  const loader = () => {
    loads++;
    return new Promise<{createRichEditor: (opts: {text: string}) => unknown}>(resolve => { resolveRich = resolve; });
  };
  browser.document.body.innerHTML = '';
  const root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
  await act(async () => root.render(react.createElement(RichEditorContext, {value: loader as never}, react.createElement(ChatFrame, {chat: standIn.chat, frame: 'page', host: {...host, autoFocus: true}}))));
  const textarea = field();
  assert.ok(textarea, 'plain textarea renders immediately');
  assert.equal(browser.document.activeElement, textarea as unknown as Element, 'autoFocus focuses plain textarea on frame 1');
  assert.equal(loads, 0, 'RichField loader stays deferred even with autoFocus until the user types or interacts');
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'Hello world');
    textarea.selectionStart = 5;
    textarea.selectionEnd = 5;
    textarea.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  assert.equal(loads, 1, 'typing into the composer triggers RichField load once');
  await act(async () => {
    resolveRich({
      createRichEditor: opts => {
        createdText = opts.text;
        return {
          focus: () => void focused++,
          setCaretAt: (offset: number) => void carets.push(offset),
          caret: () => carets.at(-1) ?? opts.text.length,
          collapsedCaret: () => carets.at(-1) ?? opts.text.length,
          setText: () => {},
          setPlaceholder: () => {},
          setTokens: () => {},
          insertToken: () => {},
          destroy: () => {},
        };
      },
    });
    await new Promise(resolve => setTimeout(resolve, 10));
  });
  assert.ok(browser.document.querySelector('.composer-rich'), 'RichField replaced textarea once loaded');
  assert.deepEqual([createdText, focused, carets], ['Hello world', 1, [5]]);
  act(() => root.unmount());
});
