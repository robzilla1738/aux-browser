// The five product names the integration thread asked for (daemon-build.md, "Requests from the integration thread" 1),
// each answering as the bindings reference records: kind, async, parameter count, and what it returns.
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {loadBundle, tempHome} from './helpers.mjs';

const bundle = await loadBundle();
// The supplied names' shapes as bindings.json recorded them (batch 1). The reference drops a name once the integration
// thread has switched it, so the shapes are kept here.
const recorded = {errorMessage: {kind: 'function', async: false, parameters: 1}, sleep$12: {kind: 'function', async: false, parameters: 2}, AuthorizationError: {kind: 'class', extends: 'Error'},
  readFileInRange: {kind: 'function', async: true, parameters: 3}, htmlToReadableMarkdown: {kind: 'function', async: true, parameters: 1}};
const made = tempHome('aux-daemon-products-');
after(made.remove);

test('each name has the recorded kind and parameters', () => {
  for (const [name, supplied] of [['errorMessage', 'errorMessage'], ['sleep', 'sleep$12'], ['AuthorizationError', 'AuthorizationError'], ['readFileInRange', 'readFileInRange'], ['htmlToReadableMarkdown', 'htmlToReadableMarkdown']]) {
    const value = bundle[name], want = recorded[supplied];
    if (want.kind === 'class') {
      assert.ok(value.prototype instanceof Error, name);
      continue;
    }
    assert.equal(typeof value, 'function', name);
    assert.equal(value.constructor.name === 'AsyncFunction', want.async, `${name} async`);
    assert.equal(value.length, want.parameters, `${name} parameters`);
  }
});

test('errorMessage, sleep and AuthorizationError', async () => {
  const {errorMessage, sleep, AuthorizationError} = bundle;
  assert.equal(errorMessage(new TypeError('bad')), 'bad');
  assert.equal(errorMessage({code: 7}), '{"code":7}');
  assert.equal(errorMessage('plain'), 'plain');
  assert.equal(errorMessage(undefined), 'undefined');
  const cycle = {};
  cycle.self = cycle;
  assert.equal(errorMessage(cycle), '[object Object]');
  await sleep(1);
  const stop = new AbortController(), waiting = sleep(60_000, stop.signal);
  stop.abort(new Error('stopped'));
  await assert.rejects(waiting, /stopped/);
  await assert.rejects(sleep(1, AbortSignal.abort(new Error('already'))), /already/);
  const refused = new AuthorizationError('No.', 403);
  assert.equal(refused.status, 403);
  assert.equal(refused.name, 'AuthorizationError');
  assert.equal(new AuthorizationError().status, 401);
});

test('readFileInRange: a range, the counts, line breaks as read_file reads them', async () => {
  const file = path.join(made.home, 'lines.txt');
  writeFileSync(file, '﻿one\r\ntwo\rthree\nfour\n');
  assert.deepEqual(await bundle.readFileInRange(file, 0, undefined), {content: 'one\ntwo\nthree\nfour\n', lineCount: 5, totalLines: 5});
  assert.deepEqual(await bundle.readFileInRange(file, 1, 2), {content: 'two\nthree', lineCount: 2, totalLines: 5});
  assert.deepEqual(await bundle.readFileInRange(file, 9, 2), {content: '', lineCount: 0, totalLines: 5});
});

test('htmlToReadableMarkdown: the article as Markdown with its title, description and favicon', async () => {
  const html = '<html><head><title>Hello page</title><meta name="description" content="A desc"><link rel="icon" href="/fav.ico"></head><body><nav>menu</nav>'
    + '<article><h1>Hello</h1><p>Some <a href="https://example.com/x">link</a> text that is long enough to count as the page\'s content here.</p><img src="/a.png" alt="pic">'
    + '<p>More paragraph text here with sufficient length to keep.</p></article><footer>foot</footer></body></html>';
  const page = await bundle.htmlToReadableMarkdown({html, url: 'https://example.com/page'});
  assert.equal(page.title, 'Hello page');
  assert.equal(page.description, 'A desc');
  assert.equal(page.favicon, 'https://example.com/fav.ico');
  const icon = async (head, url = 'https://example.com/a/page') => (await bundle.htmlToReadableMarkdown({html: `<html><head>${head}</head><body><p>x</p></body></html>`, url})).favicon;
  assert.equal(await icon('<link rel="shortcut icon" href="s.ico"><meta property="og:image:favicon" content="//cdn.example.com/og.png">'), 'https://cdn.example.com/og.png');
  assert.equal(await icon('<link rel="shortcut icon" href="s.ico">'), 'https://example.com/a/s.ico');
  assert.equal(await icon(''), 'https://example.com/favicon.ico');
  assert.equal(await icon('<link rel="icon" href="javascript:alert(1)">'), '');
  assert.equal(await icon('', 'file:///tmp/page.html'), '');
  const table = (await bundle.htmlToReadableMarkdown({url: 'https://example.com/t', html: '<html><body><article><p>' + 'Words for the reader to count here. '.repeat(30) + '</p><table><tr><th>A</th><th>B</th><th>C</th></tr>'
    + '<tr><td>1</td><td>2</td><td></td></tr><tr><td colspan="2">wide</td><td>3</td></tr></table></article></body></html>'})).content;
  assert.match(table, /\| 1 \| 2 \|  \|\n\| wide \| 3 \|(\n|$)/);
  assert.match(page.content, /^## Hello\n\nSome \[link\]\(https:\/\/example\.com\/x\) text/);
  assert.match(page.content, /!\[pic\]\(https:\/\/example\.com\/a\.png\)/);
  assert.doesNotMatch(page.content, /menu|foot/);
  // A page that leaves out <html>, <head> and <body> is read as a browser builds it: its title in the head, its text in the body.
  const bare = await bundle.htmlToReadableMarkdown({html: '<!doctype html><title>Local note</title><p>The local word is PERSIMMON.</p>', url: 'http://127.0.0.1/'});
  assert.deepEqual([bare.title, bare.content], ['Local note', 'The local word is PERSIMMON.']);
  assert.equal((await bundle.htmlToReadableMarkdown({html: '<html><head><title>t</title></head><p>No body tag.</p></html>'})).content, 'No body tag.');
  const plain = await bundle.htmlToReadableMarkdown({html, url: 'https://example.com/page', options: {removeImages: true}});
  assert.doesNotMatch(plain.content, /!\[pic\]/);
});
