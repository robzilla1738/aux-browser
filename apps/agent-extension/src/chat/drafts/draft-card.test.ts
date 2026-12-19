import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'matchMedia', 'requestAnimationFrame'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

let vite: ViteDevServer;
let draw: (text: string, isStreaming: boolean) => Promise<void>;
/** Mounts a reply as the chat does (`Markdown`), synchronously: what it shows before anything else can run. */
let mountReply: (text: string) => void;
let copyOf: typeof import('./DraftCard.tsx').copyOf;
let drawBoundary: (code: string, child: () => never) => Promise<void>;
let draftOf: typeof import('./draft.ts').draftOf;
let readJson: typeof import('./draft.ts').readJson;
let unmount = () => {};
let act: typeof import('react').act;
/** The renderer's own arrival, asked for as the chat page asks for it. */
let markdownArrived: Promise<unknown>;

{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const {default: MarkdownRenderer} = (await vite.ssrLoadModule('/src/chat/view/MarkdownRenderer.tsx')) as typeof import('../view/MarkdownRenderer.tsx');
  // Loaded as the chat page loads it: the renderer is asked for after the first paint.
  const {Markdown, preloadMarkdown} = (await vite.ssrLoadModule('/src/chat/view/Markdown.tsx')) as typeof import('../view/Markdown.tsx');
  markdownArrived = preloadMarkdown();
  const cards = (await vite.ssrLoadModule('/src/chat/drafts/DraftCard.tsx')) as typeof import('./DraftCard.tsx');
  copyOf = cards.copyOf;
  ({draftOf, readJson} = (await vite.ssrLoadModule('/src/chat/drafts/draft.ts')) as typeof import('./draft.ts'));
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  const root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
  unmount = () => act(() => root.unmount());
  // A boundary round a child that throws, beside the rest of a page, in a root of its own.
  drawBoundary = async (code, child) => {
    const host = browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement;
    const second = createRoot(host);
    await act(async () => second.render(react.createElement('div', null, react.createElement('p', null, 'The page'), react.createElement(cards.CardBoundary, {code, children: react.createElement(child)}))));
    await act(async () => void (await new Promise(resolve => setTimeout(resolve, 20))));
  };
  mountReply = text => act(() => root.render(react.createElement('div', {key: text}, react.createElement(Markdown, {text, isStreaming: false}))));
  draw = async (text, isStreaming) => {
    await act(async () => root.render(react.createElement(MarkdownRenderer, {text, isStreaming})));
    await act(async () => void (await new Promise(resolve => setTimeout(resolve, 20))));
  };
}
after(() => (unmount(), vite.close()));

const one = (selector: string) => browser.document.querySelector(selector);
const words = (selector: string) => one(selector)?.textContent ?? null;
const POST = '{"profile":{"authorName":"Alex Rivera","handle":"demo_writer"},"body":"You type “git.”\\n\\nDo you mean the GitHub tab?"}';

test('the reported reply draws its post as a card: author, handle, the words with their breaks, and the count', async () => {
  await draw(`My pick — lead with the ambiguity, then drop the proof:\n\n\`\`\`x-tweet-draft\n${POST}\n\`\`\`\n\nTwo other angles.`, false);
  assert.equal(one('[data-streamdown="code-block"]'), null, 'no code block');
  assert.ok(!browser.document.body.textContent!.includes('"profile"'), 'no JSON');
  assert.equal(words('.chat-draft__name'), 'Alex Rivera');
  assert.equal(words('.chat-draft__detail'), '@demo_writer');
  assert.equal(words('.chat-draft__body'), 'You type “git.”\n\nDo you mean the GitHub tab?');
  assert.equal(words('.chat-draft__count'), '44 / 280');
  assert.ok(one('.chat-draft__header button[aria-label="Copy"]'), 'Copy');
});

test('a fence named another way finds its card', async () => {
  await draw('```X-Tweet-Draft\n{"body":"Hi"}\n```', false);
  assert.equal(words('.chat-draft__label'), 'X post draft');
});

test('while it streams: nothing while the fence’s name is written, then a still frame, then the words as they come', async () => {
  await draw('My pick:\n\n```x-tweet-dr', true);
  assert.deepEqual([one('[data-streamdown="code-block"]'), one('.chat-draft')], [null, null]);
  await draw('My pick:\n\n```x-tweet-draft\n{"prof', true);
  assert.ok(one('.chat-draft__skeleton'), 'a still frame');
  assert.equal(one('.chat-draft__header button'), null, 'no Copy until it is whole');
  await draw('My pick:\n\n```x-tweet-draft\n{"profile":{"authorName":"Alex Rivera","handle":"demo_writer"},"body":"You type “git.”\\n\\nDo y', true);
  assert.equal(words('.chat-draft__name'), 'Alex Rivera');
  assert.equal(words('.chat-draft__body'), 'You type “git.”\n\nDo y');
  assert.ok(!browser.document.body.textContent!.includes('{'), 'never the JSON');
});

test('code blocks are numbered from two lines of code, never for prose or one line', async () => {
  const numbered = () => [...browser.document.querySelectorAll('[data-streamdown="code-block-body"] code')].map(code => code.querySelector('[class*="counter-increment"]') !== null);
  await draw('```bash\nnpm install\n```\n\n```ts\nconst a = 1;\nconst b = 2;\n```\n\n```\nA wrapped line of prose.\nAnother.\n```\n\n```text\nOne\nTwo\n```', false);
  assert.deepEqual(numbered(), [false, true, false, false]);
});

test('a code block and a table are as tall as they are, never a box that hides their end', async () => {
  const rows = Array.from({length: 40}, (_, index) => `| ${index} | row |`).join('\n');
  await draw(`\`\`\`ts\n${'const a = 1;\n'.repeat(60)}\`\`\`\n\n| n | what |\n|---|---|\n${rows}`, false);
  const capped = [...browser.document.querySelectorAll('[data-streamdown="code-block-body"], [data-streamdown="table-wrapper"] *')].filter(node => (node as unknown as HTMLElement).style.maxHeight);
  assert.ok(one('[data-streamdown="code-block-body"]') && one('[data-streamdown="table"]'));
  assert.deepEqual(capped, []);
});

test('a link still being written goes nowhere until its address has come', async () => {
  await draw('See [the guide](https://example.com/gu', true);
  const link = one('a[data-streamdown="link"]');
  assert.equal(link?.textContent, 'the guide');
  assert.deepEqual([link?.hasAttribute('href'), link?.hasAttribute('data-incomplete')], [false, true]);
  await draw('See [the guide](https://example.com/guide).', false);
  assert.equal(one('a[data-streamdown="link"]')?.getAttribute('href'), 'https://example.com/guide');
});

test('a whole block the card cannot hold is its code block, never a still frame, and none of its text is lost', async () => {
  const code = () => one('[data-streamdown="code-block-body"]')?.textContent ?? '';
  // Broken past what can be forgiven: drawn as the card while it streams, as its code once whole.
  const broken = '{"profile":{"authorName":"Sam"},"likes": 12 13, "body":"Ship it"}';
  await draw(`\`\`\`x-tweet-draft\n${broken}`, true);
  assert.equal(words('.chat-draft__name'), 'Sam');
  await draw(`\`\`\`x-tweet-draft\n${broken}\n\`\`\``, false);
  assert.deepEqual([one('.chat-draft'), one('.chat-draft__skeleton')], [null, null]);
  assert.ok(code().includes('"likes": 12 13, "body":"Ship it"'), code());
  // Nothing a card shows, or not an object: the same.
  for (const block of ['{}', '["a", "b"]', '{"stats": {"likes": 3}}']) {
    await draw('Another reply.', false);
    await draw(`\`\`\`x-tweet-draft\n${block}\n\`\`\``, false);
    assert.deepEqual([one('.chat-draft'), one('.chat-draft__skeleton'), code().replace(/\s/g, '')], [null, null, block.replace(/\s/g, '')]);
  }
  // Slightly wrong JSON a model writes is still the card.
  await draw("```x-tweet-draft\n{'profile': {'authorName': 'Sam',}, 'body': 'It's \"done\" now',}\n```", false);
  assert.deepEqual([words('.chat-draft__name'), words('.chat-draft__body'), one('[data-streamdown="code-block"]')], ['Sam', 'It\'s "done" now', null]);
});

test('an author with only a headline has no name line and no "@undefined"', async () => {
  await draw('```linkedin-post-draft\n{"profile":{"headline":"Founder at Aux"},"body":"Hi"}\n```', false);
  assert.deepEqual([one('.chat-draft__name'), one('.chat-draft__avatar'), words('.chat-draft__detail')], [null, null, 'Founder at Aux']);
  assert.ok(!browser.document.body.textContent!.includes('undefined'));
});

test('Copy takes what the card shows of the draft, each field under its name, and nothing it does not show', () => {
  const email = draftOf('gmail-draft', '{"to":["casey@example.com"],"subject":"Thursday","body":"Could we move it?","draft":"unused"}')!;
  assert.equal(copyOf(email), 'To: casey@example.com\nSubject: Thursday\n\nCould we move it?');
  const event = draftOf('calendar-event-draft', '{"title":"Review","time":"Thu 2 PM","description":"Agenda"}')!;
  assert.equal(copyOf(event), 'Review\nWhen: Thu 2 PM\n\nAgenda');
  const post = draftOf('x-tweet-draft', '{"profile":{"authorName":"Sam"},"body":"Ship it","stats":{"likes":3}}')!;
  assert.equal(copyOf(post), 'Ship it');
});

test('once the renderer has arrived a new reply is drawn as Markdown at once, never plain first', async () => {
  await markdownArrived;
  mountReply('A **bold** start');
  assert.equal(one('.chat-markdown--plain'), null);
  assert.equal(one('[data-streamdown="strong"]')?.textContent, 'bold');
});

test('quotes a model left unescaped, commas after them, are part of the words: the card is whole, never cut short', async () => {
  const body = (code: string, fence: Parameters<typeof draftOf>[0] = 'x-tweet-draft') => {
    const draft = draftOf(fence, code)!;
    return [draft.body, draft.isBroken, draft.fields.map(field => field.value)];
  };
  assert.deepEqual(body('{"body": "Three words: "fast", "simple", "yours"."}'), ['Three words: "fast", "simple", "yours".', false, []]);
  assert.deepEqual(body('{"body": "Pick "A", "B" or "C"", "to": "x"}', 'imessage-draft'), ['Pick "A", "B" or "C"', false, ['x']]);
  assert.deepEqual(body('{"to": "x", "body": "Options "A", "B""}', 'imessage-draft'), ['Options "A", "B"', false, ['x']]);
  await draw('```x-tweet-draft\n{"body": "Three words: "fast", "simple", "yours"."}\n```', false);
  assert.equal(words('.chat-draft__body'), 'Three words: "fast", "simple", "yours".');
  // Ended inside a string or a key: once the fence has closed, that is not a whole card but its code.
  for (const cut of ['{"to": "x", "body": "Ship it', '{"body": "Ship it", "to', '{"body": "Ship it", "to":']) {
    assert.equal(draftOf('imessage-draft', cut)!.isBroken, true, cut);
    await draw('Another reply.', false);
    await draw(`\`\`\`imessage-draft\n${cut}\n\`\`\``, false);
    assert.deepEqual([one('.chat-draft'), one('[data-streamdown="code-block-body"]')?.textContent?.includes('Ship it')], [null, true], cut);
  }
});

test('an event with a description and a message to its guests shows and copies both', async () => {
  const event = draftOf('calendar-event-draft', '{"title":"Lunch","time":"Noon","description":"Agenda","draft":"Hi all, join us"}')!;
  assert.deepEqual([event.body, event.message], ['Agenda', 'Hi all, join us']);
  assert.equal(copyOf(event), 'Lunch\nWhen: Noon\n\nAgenda\n\nMessage:\nHi all, join us');
  await draw('```calendar-event-draft\n{"title":"Lunch","time":"Noon","description":"Agenda","draft":"Hi all, join us"}\n```', false);
  assert.deepEqual([...browser.document.querySelectorAll('.chat-draft__body')].map(node => node.textContent), ['Agenda', 'Hi all, join us']);
  assert.equal(words('.chat-draft__section-name'), 'Message');
  // With only one of them, it is the event's words, as before.
  assert.equal(draftOf('calendar-event-draft', '{"title":"Lunch","draft":"Hi all"}')!.message, undefined);
});

test('JSON nested past any draft stops as broken instead of exhausting the stack, and a card that throws is its code', async () => {
  const deep = readJson('['.repeat(10_000))!;
  assert.equal(deep.isBroken, true);
  await draw(`\`\`\`x-tweet-draft\n${'['.repeat(10_000)}\n\`\`\``, false);
  assert.ok(one('[data-streamdown="code-block-body"]'), 'drawn as its code');
  assert.deepEqual(Object.getPrototypeOf(readJson('{"__proto__": {"body": "x"}}')!.value), Object.prototype);
  const errors = console.error;
  console.error = () => {};
  try {
    await drawBoundary('{"body": "boom"}', () => {
      throw new Error('a card that throws');
    });
  } finally {
    console.error = errors;
  }
  assert.ok(browser.document.body.textContent!.includes('The page'));
  assert.ok([...browser.document.querySelectorAll('[data-streamdown="code-block-body"]')].some(node => node.textContent!.includes('"boom"')));
});
