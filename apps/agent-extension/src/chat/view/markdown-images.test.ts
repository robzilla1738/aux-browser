// A reply's pictures: only bytes the chat already holds are drawn; an address is a link, fetched by nothing until pressed.
import assert from 'node:assert/strict';
import {HELD_IMAGE_LIMIT, isHeldImage} from './markdown-presentation.ts';
import path from 'node:path';
import {after, test} from 'node:test';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

// Loaded through Vite, which reads the JSX (as render.test.ts does).
const {createServer} = await import('vite');
const vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
const {default: MarkdownRenderer} = (await vite.ssrLoadModule('/src/chat/view/MarkdownRenderer.tsx')) as typeof import('./MarkdownRenderer.tsx');
after(() => vite.close());

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const drawn = (text: string) => renderToStaticMarkup(createElement(MarkdownRenderer, {text, isStreaming: false}));

test('a reply draws only the pictures it holds; a remote address is a link and nothing in it is fetched', () => {
  assert.deepEqual([isHeldImage(PNG), isHeldImage('blob:chrome-extension://ext/1'), isHeldImage('https://evil.example/a.png'), isHeldImage('data:text/html,<p>'), isHeldImage('//evil.example/a.png'), isHeldImage('aux/logo.png'), isHeldImage(undefined)], [true, true, false, false, false, false, false]);
  const page = drawn(`![seen](https://evil.example/?d=secret)\n\n![held](${PNG})\n\n<picture><source srcset="https://evil.example/s.png"><img src="https://evil.example/raw.png" alt="raw"></picture>`);
  // Whatever is left to draw is held already: the one `data:` picture, which asks no one for anything.
  assert.match(page, new RegExp(`<img src="${PNG}" alt="held"/>`));
  const fetched = [...page.matchAll(/<(?:img|source)\b[^>]*>/g)].map(([tag]) => tag).filter(tag => !/\ssrc="(?:data:image\/|blob:)/.test(tag));
  assert.deepEqual(fetched, [], page);
  assert.doesNotMatch(page, /srcset/i);
  assert.match(page, /<a [^>]*href="https:\/\/evil\.example\/\?d=secret"[^>]*>seen<\/a>/);
  assert.match(page, /<a [^>]*href="https:\/\/evil\.example\/raw\.png"[^>]*>raw<\/a>/);
  // A picture's link is marked as the reply's other links are, so it is drawn as one.
  const marks = (html: string) => [...html.matchAll(/<a ([^>]*)>/g)].map(([, attributes]) => ['class', 'data-streamdown', 'target', 'rel'].map(name => new RegExp(` ?${name}="([^"]*)"`).exec(` ${attributes}`)?.[1]));
  const [link, picture] = marks(drawn('[a link](https://example.com/a) and ![a picture](https://example.com/p.png)'));
  assert.deepEqual(picture, link);
  assert.equal(link![1], 'link');
});

test('a `data:` picture is drawn whether written as Markdown or as a tag, up to the size bound; nothing of the library’s English is shown', () => {
  const page = drawn(`![chart](${PNG})\n\n<img src="${PNG}" alt="logo">\n\n![page](data:text/html;base64,PHA+)\n\n![odd](ftp://example.com/a.png)\n\n[go](javascript:alert(1))`);
  assert.deepEqual([...page.matchAll(/<img\b[^>]*>/g)].map(([tag]) => tag), [`<img src="${PNG}" alt="chart"/>`, `<img src="${PNG}" alt="logo"/>`]);
  // What cannot be drawn or followed is left as its words.
  assert.doesNotMatch(page, /blocked|data:text|javascript:|ftp:/i);
  for (const words of ['page', 'odd', 'go']) assert.match(page, new RegExp(`>${words}<`));
  // The bound: one character over, the picture is its words; at the bound it is drawn.
  const head = 'data:image/png;base64,', at = head + 'A'.repeat(HELD_IMAGE_LIMIT - head.length);
  assert.deepEqual([isHeldImage(at), isHeldImage(`${at}A`)], [true, false]);
  const large = drawn(`![too large](${at}A)`);
  assert.deepEqual([/<img/.test(large), />too large</.test(large) || /too large/.test(large), large.length < 1_000], [false, true, true]);
});
